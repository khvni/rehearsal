import type { CodeSandbox } from "../contracts";
import { CloudflareCodeSandbox, cloudflareSandboxBinding } from "./cloudflare";
import { NodeCodeSandbox } from "./node";

export { CloudflareCodeSandbox, cloudflareSandboxBinding, SandboxUnavailableError } from "./cloudflare";
export { NodeCodeSandbox } from "./node";

export async function selectSandbox(): Promise<CodeSandbox> {
  const node = new NodeCodeSandbox();
  const binding = await cloudflareSandboxBinding();
  return binding ? new CloudflareCodeSandbox(binding, node) : node;
}

export async function sandboxName(): Promise<string> {
  return (await selectSandbox()).name;
}
