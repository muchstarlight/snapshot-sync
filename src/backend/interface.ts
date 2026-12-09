import type { BackendType } from "../types";

export class CloudNotFoundError extends Error {
  constructor(message = "云端对象不存在") {
    super(message);
    this.name = "CloudNotFoundError";
  }
}

export class CloudPreconditionError extends Error {
  constructor(message = "云端对象在条件写入前已发生变化") {
    super(message);
    this.name = "CloudPreconditionError";
  }
}

export class CloudConditionalUnsupportedError extends Error {
  constructor(message = "云端服务端不支持条件写入") {
    super(message);
    this.name = "CloudConditionalUnsupportedError";
  }
}

export class CloudAuthError extends Error {
  constructor(message = "云端身份验证或权限校验失败") {
    super(message);
    this.name = "CloudAuthError";
  }
}

export class CloudRequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "CloudRequestError";
  }
}

export interface GetObjectResult {
  data: Uint8Array;
  etag?: string;
}

export interface ListedObject {
  key: string;
  size?: number;
}

export interface CloudBackend {
  readonly type: BackendType;
  getObject(key: string): Promise<GetObjectResult>;
  putObject(key: string, data: Uint8Array, contentType?: string): Promise<{ etag?: string }>;
  putObjectIfUnchanged(
    key: string, data: Uint8Array, expectedEtag: string | undefined, existed: boolean,
  ): Promise<{ etag?: string }>;
  deleteObject(key: string): Promise<void>;
  listObjects(prefix: string): Promise<ListedObject[]>;
  checkConnectivity(): Promise<void>;
}

export function conditionalWriteHeaders(expectedEtag: string | undefined, existed: boolean): Record<string, string> {
  if (!existed) return { "If-None-Match": "*" };
  if (!expectedEtag) throw new CloudConditionalUnsupportedError("The existing cloud object has no ETag");
  return { "If-Match": expectedEtag };
}

export function readEtag(headers: Record<string, string>): string | undefined {
  return Object.entries(headers).find(([name]) => name.toLowerCase() === "etag")?.[1];
}

export function throwCloudRequestError(status: number, operation: string): never {
  const message = `${operation} 请求失败（HTTP ${status}）`;
  if (status === 404) throw new CloudNotFoundError(message);
  if (status === 401 || status === 403) throw new CloudAuthError(message);
  throw new CloudRequestError(status, message);
}

export function parseCloudXml(text: string, root: string, status: number): Element {
  const document = new DOMParser().parseFromString(text, "application/xml");
  if (document.documentElement.localName !== root || document.getElementsByTagNameNS("*", "parsererror").length) {
    throw new CloudRequestError(status, `云端返回的 ${root} XML 响应格式无效`);
  }
  return document.documentElement;
}
