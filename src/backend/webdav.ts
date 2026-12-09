import { requestUrl, type RequestUrlResponse } from "obsidian";
import { bytesToBase64, toArrayBuffer } from "../crypto";
import type { WebDavSettings } from "../types";
import {
  CloudConditionalUnsupportedError,
  parseCloudXml, readEtag, throwCloudRequestError,
  type CloudBackend, type GetObjectResult, type ListedObject,
} from "./interface";

const propertyQuery = '<?xml version="1.0" encoding="utf-8"?>' +
  '<propfind xmlns="DAV:"><prop><resourcetype/><getcontentlength/></prop></propfind>';

export class WebDavBackend implements CloudBackend {
  readonly type = "webdav";
  private readonly baseUrl: string;
  private readonly prefix: string;
  private readonly authorization: string;
  private readonly directories = new Set<string>();
  private readonly pendingDirectories = new Map<string, Promise<void>>();

  constructor(settings: WebDavSettings) {
    const url = new URL(settings.url);
    this.baseUrl = url.origin + url.pathname.replace(/\/+$/, "") + "/";
    const prefix = settings.prefix.replace(/^\/+|\/+$/g, "");
    this.prefix = prefix ? `${prefix}/` : "";
    this.authorization = `Basic ${bytesToBase64(new TextEncoder().encode(`${settings.username}:${settings.password}`))}`;
  }

  private url(path: string): string {
    return this.baseUrl + path.split("/").map(encodeURIComponent).join("/");
  }

  private request(
    method: string, path: string, headers: Record<string, string> = {}, body?: string | ArrayBuffer,
  ): Promise<RequestUrlResponse> {
    return requestUrl({
      url: this.url(path), method, body, throw: false,
      headers: { Authorization: this.authorization, ...headers },
    });
  }

  private propfind(path: string, depth: "0" | "1"): Promise<RequestUrlResponse> {
    return this.request("PROPFIND", path, { Depth: depth, "Content-Type": "application/xml; charset=utf-8" }, propertyQuery);
  }

  private async ensureDirectories(path: string): Promise<void> {
    let directory = "";
    for (const segment of path.split("/").filter(Boolean)) {
      directory += `${segment}/`;
      if (this.directories.has(directory)) continue;
      const existing = this.pendingDirectories.get(directory);
      if (existing) {
        await existing;
        continue;
      }
      const current = directory;
      const pending = this.request("MKCOL", current).then(({ status }) => {
        if (status !== 200 && status !== 201 && status !== 204 && status !== 405 && status !== 301) {
          throwCloudRequestError(status, "WebDAV MKCOL");
        }
        this.directories.add(current);
      }).finally(() => this.pendingDirectories.delete(current));
      this.pendingDirectories.set(current, pending);
      await pending;
    }
  }

  async getObject(key: string): Promise<GetObjectResult> {
    const response = await this.request("GET", this.prefix + key);
    if (response.status !== 200) throwCloudRequestError(response.status, "WebDAV GET");
    return { data: new Uint8Array(response.arrayBuffer), etag: readEtag(response.headers) };
  }

  private async put(key: string, data: Uint8Array, headers: Record<string, string>): Promise<RequestUrlResponse> {
    const path = this.prefix + key;
    await this.ensureDirectories(path.slice(0, path.lastIndexOf("/") + 1));
    return this.request("PUT", path, headers, toArrayBuffer(data));
  }

  async putObject(key: string, data: Uint8Array, contentType = "application/octet-stream"): Promise<{ etag?: string }> {
    const response = await this.put(key, data, { "Content-Type": contentType });
    if (response.status < 200 || response.status >= 300) throwCloudRequestError(response.status, "WebDAV PUT");
    return { etag: readEtag(response.headers) };
  }

  async putObjectIfUnchanged(
    _key: string, _data: Uint8Array, _expectedEtag: string | undefined, _existed: boolean,
  ): Promise<{ etag?: string }> {
    // 多数 WebDAV 服务端不支持或静默忽略 If-Match/If-None-Match，统一交由上层走「写前校验 + 写入 + 写后回读校验」
    throw new CloudConditionalUnsupportedError("WebDAV 后端使用写前复核与写后回读校验");
  }

  async deleteObject(key: string): Promise<void> {
    const response = await this.request("DELETE", this.prefix + key);
    if (response.status !== 404 && (response.status < 200 || response.status >= 300)) {
      throwCloudRequestError(response.status, "WebDAV DELETE");
    }
  }

  async listObjects(prefix: string): Promise<ListedObject[]> {
    const objects = new Map<string, ListedObject>();
    const start = prefix.slice(0, prefix.lastIndexOf("/") + 1);
    const queue = [start];
    const visited = new Set(queue);
    for (let index = 0; index < queue.length; index++) {
      const directory = queue[index];
      const path = this.prefix + directory;
      const response = await this.propfind(path, "1");
      if (response.status === 404) continue;
      if (response.status !== 207) throwCloudRequestError(response.status, "WebDAV PROPFIND");
      const root = parseCloudXml(response.text, "multistatus", response.status);
      const directoryUrl = this.url(path);
      const directoryPath = decodeURIComponent(new URL(directoryUrl).pathname);
      for (const item of Array.from(root.getElementsByTagNameNS("*", "response"))) {
        const href = item.getElementsByTagNameNS("*", "href")[0]?.textContent?.trim();
        if (!href) continue;
        const hrefPath = decodeURIComponent(new URL(href, directoryUrl).pathname);
        if (!hrefPath.startsWith(directoryPath)) continue;
        const name = hrefPath.slice(directoryPath.length).replace(/\/$/, "");
        if (!name || name.includes("/")) continue;

        const properties = Array.from(item.getElementsByTagNameNS("*", "propstat")).filter(propstat => {
          const status = propstat.getElementsByTagNameNS("*", "status")[0]?.textContent;
          return /\s2\d\d(?:\s|$)/.test(status ?? "");
        });
        if (!properties.length) continue;
        const key = directory + name;
        const isCollection = hrefPath.endsWith("/") || properties.some(prop => prop.getElementsByTagNameNS("*", "collection").length);
        if (isCollection) {
          const child = `${key}/`;
          if ((child.startsWith(prefix) || prefix.startsWith(child)) && !visited.has(child)) {
            visited.add(child);
            queue.push(child);
          }
        } else if (key.startsWith(prefix)) {
          const length = properties.map(prop => prop.getElementsByTagNameNS("*", "getcontentlength")[0]?.textContent)
            .find(value => value != null && value.trim() !== "");
          const size = Number.parseInt(length ?? "", 10);
          objects.set(key, { key, size: Number.isFinite(size) ? size : undefined });
        }
      }
    }
    return Array.from(objects.values());
  }

  async checkConnectivity(): Promise<void> {
    let response = await this.propfind(this.prefix, "0");
    if (response.status === 404 && this.prefix) {
      await this.ensureDirectories(this.prefix);
      response = await this.propfind(this.prefix, "0");
    }
    if (response.status !== 207) throwCloudRequestError(response.status, "WebDAV PROPFIND");
    parseCloudXml(response.text, "multistatus", response.status);
  }
}
