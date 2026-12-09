import { requestUrl, type RequestUrlResponse } from "obsidian";
import { bytesToHex, sha256Hex, toArrayBuffer } from "../crypto";
import type { S3Settings } from "../types";
import {
  CloudConditionalUnsupportedError, CloudPreconditionError, CloudRequestError,
  conditionalWriteHeaders, parseCloudXml, readEtag, throwCloudRequestError,
  type CloudBackend, type GetObjectResult, type ListedObject,
} from "./interface";

const encoder = new TextEncoder();
const emptyBody = new Uint8Array(0);

function encode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

async function hmac(secret: ArrayBuffer, value: string): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", key, encoder.encode(value));
}

function xmlValue(parent: Element, name: string): string | undefined {
  return parent.getElementsByTagNameNS("*", name)[0]?.textContent ?? undefined;
}

export class S3Backend implements CloudBackend {
  readonly type = "s3";
  private readonly endpoint: URL;
  private readonly bucketPath: string;
  private readonly prefix: string;
  private readonly region: string;

  constructor(private readonly settings: S3Settings) {
    this.endpoint = new URL(settings.endpoint);
    this.region = settings.region || "us-east-1";
    const prefix = (settings.prefix ?? "").replace(/^\/+|\/+$/g, "");
    this.prefix = prefix ? `${prefix}/` : "";

    const endpointPath = this.endpoint.pathname.replace(/\/+$/, "").split("/")
      .map(segment => encode(decodeURIComponent(segment))).join("/");
    if (settings.forcePathStyle) {
      this.bucketPath = `${endpointPath}/${encode(settings.bucket)}/`;
    } else {
      this.endpoint.hostname = `${settings.bucket}.${this.endpoint.hostname}`;
      this.bucketPath = `${endpointPath}/`;
    }
  }

  private async request(
    method: string, uri: string, query: Record<string, string> = {},
    data?: Uint8Array, extraHeaders: Record<string, string> = {}, contentType?: string,
  ): Promise<RequestUrlResponse> {
    const body = data && toArrayBuffer(data);
    const payloadHash = await sha256Hex(body ? new Uint8Array(body) : emptyBody);
    const date = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
    const day = date.slice(0, 8);
    const scope = `${day}/${this.region}/s3/aws4_request`;
    const canonicalQuery = Object.entries(query).map(([key, value]) => `${encode(key)}=${encode(value)}`).sort().join("&");

    const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
    const canonicalHeaders = `host:${this.endpoint.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${date}\n`;
    const canonicalRequest = [method, uri, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join("\n");
    const toSign = `AWS4-HMAC-SHA256\n${date}\n${scope}\n${await sha256Hex(encoder.encode(canonicalRequest))}`;
    const dateKey = await hmac(toArrayBuffer(encoder.encode(`AWS4${this.settings.secretAccessKey}`)), day);
    const regionKey = await hmac(dateKey, this.region);
    const serviceKey = await hmac(regionKey, "s3");
    const signingKey = await hmac(serviceKey, "aws4_request");
    const signature = bytesToHex(new Uint8Array(await hmac(signingKey, toSign)));

    return requestUrl({
      url: `${this.endpoint.origin}${uri}${canonicalQuery ? `?${canonicalQuery}` : ""}`,
      method, body, contentType, throw: false,
      headers: {
        ...extraHeaders,
        "x-amz-date": date,
        "x-amz-content-sha256": payloadHash,
        Authorization: `AWS4-HMAC-SHA256 Credential=${this.settings.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
      },
    });
  }

  private objectPath(key: string): string {
    return this.bucketPath + (this.prefix + key).split("/").map(encode).join("/");
  }

  async getObject(key: string): Promise<GetObjectResult> {
    const response = await this.request("GET", this.objectPath(key));
    if (response.status !== 200) throwCloudRequestError(response.status, "S3 GET");
    return { data: new Uint8Array(response.arrayBuffer), etag: readEtag(response.headers) };
  }

  async putObject(key: string, data: Uint8Array, contentType = "application/octet-stream"): Promise<{ etag?: string }> {
    const response = await this.request("PUT", this.objectPath(key), {}, data, {}, contentType);
    if (response.status < 200 || response.status >= 300) throwCloudRequestError(response.status, "S3 PUT");
    return { etag: readEtag(response.headers) };
  }

  async putObjectIfUnchanged(
    key: string, data: Uint8Array, expectedEtag: string | undefined, existed: boolean,
  ): Promise<{ etag?: string }> {
    const headers = conditionalWriteHeaders(expectedEtag, existed);
    const response = await this.request("PUT", this.objectPath(key), {}, data, headers, "application/octet-stream");
    if (response.status === 409 || response.status === 412) throw new CloudPreconditionError();
    if (response.status === 501 || (response.status === 400 &&
      /NotImplemented|UnsupportedHeader|if-(?:none-)?match/i.test(response.text))) {
      throw new CloudConditionalUnsupportedError();
    }
    if (response.status < 200 || response.status >= 300) throwCloudRequestError(response.status, "S3 conditional PUT");
    return { etag: readEtag(response.headers) };
  }

  async deleteObject(key: string): Promise<void> {
    const response = await this.request("DELETE", this.objectPath(key));
    if (response.status !== 404 && (response.status < 200 || response.status >= 300)) {
      throwCloudRequestError(response.status, "S3 DELETE");
    }
  }

  private async listPage(prefix: string, params: Record<string, string> = {}): Promise<Element> {
    const response = await this.request("GET", this.bucketPath, {
      "list-type": "2", prefix: this.prefix + prefix, ...params,
    });
    if (response.status !== 200) throwCloudRequestError(response.status, "S3 ListObjectsV2");
    return parseCloudXml(response.text, "ListBucketResult", response.status);
  }

  async listObjects(prefix: string): Promise<ListedObject[]> {
    const objects: ListedObject[] = [];
    let token: string | undefined;
    do {
      const page = await this.listPage(prefix, token ? { "continuation-token": token } : {});
      for (const item of Array.from(page.getElementsByTagNameNS("*", "Contents"))) {
        const key = xmlValue(item, "Key");
        if (key === undefined || !key.startsWith(this.prefix + prefix) || key === this.prefix) continue;
        const size = Number.parseInt(xmlValue(item, "Size") ?? "", 10);
        objects.push({ key: key.slice(this.prefix.length), size: Number.isFinite(size) ? size : undefined });
      }
      if (xmlValue(page, "IsTruncated")?.trim() !== "true") break;
      const nextToken = xmlValue(page, "NextContinuationToken");
      if (!nextToken || nextToken === token) throw new CloudRequestError(200, "Invalid S3 continuation token");
      token = nextToken;
    } while (token);
    return objects;
  }

  async checkConnectivity(): Promise<void> {
    await this.listPage("", { "max-keys": "1" });
  }
}
