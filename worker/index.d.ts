export declare const SECURITY_HEADERS: Readonly<Record<string, string>>;
interface AssetsBinding {
  fetch(request: Request): Promise<Response>;
}
declare const worker: { fetch(request: Request, env: { ASSETS: AssetsBinding }): Promise<Response> };
export default worker;
