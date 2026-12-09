import { requestUrl } from "obsidian";
import { extractJson } from "./prompt";

export type LlmProvider = "ollama" | "openai";

interface OllamaChatResponse {
  message?: { role: string; content: string };
  response?: string;
  error?: string;
}

interface OpenAIChatResponse {
  choices?: Array<{
    message?: {
      content?: string | Array<{ text?: string }>;
    };
  }>;
  error?: { message?: string } | string;
}

export interface LlmModelInfo {
  name: string;
  remoteHost?: string;
  size?: number;
  parameterSize?: string;
}

function joinUrl(host: string, path: string): string {
  const trimmed = host.replace(/\/+$/, "");
  return `${trimmed}${path}`;
}

/**
 * OpenAI-compatible servers normally expose their API under /v1. If the
 * author enters only the server address, add /v1. If they provide a path
 * explicitly, keep it so proxies with custom prefixes still work.
 */
function openAiBaseUrl(host: string): string {
  const trimmed = host.trim().replace(/\/+$/, "");
  try {
    const url = new URL(trimmed);
    if (url.pathname === "" || url.pathname === "/") url.pathname = "/v1";
    return url.toString().replace(/\/+$/, "");
  } catch {
    return /\/v1$/i.test(trimmed) ? trimmed : `${trimmed}/v1`;
  }
}

function isPrivateHost(host: string): boolean {
  const trimmed = host.trim();
  try {
    const url = new URL(trimmed);
    let name = url.hostname.toLowerCase();
    if (name.startsWith("[") && name.endsWith("]")) name = name.slice(1, -1);

    if (name === "localhost" || name === "127.0.0.1" || name === "::1" || name === "0.0.0.0") {
      return true;
    }
    if (
      name.endsWith(".local") ||
      name.endsWith(".localhost") ||
      name.endsWith(".internal") ||
      name.endsWith(".lan") ||
      name.endsWith(".home")
    ) {
      return true;
    }

    const ipv4 = name.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4) {
      const a = Number(ipv4[1]);
      const b = Number(ipv4[2]);
      if (a === 10 || a === 127) return true;
      if (a === 192 && b === 168) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 169 && b === 254) return true;
    }

    return name.includes(":") && (name.startsWith("fc") || name.startsWith("fd") || name.startsWith("fe80"));

  } catch {
    return (
      /^(localhost|127\.0\.0\.1|::1)(?::|$)/i.test(trimmed) ||
      /\.(local|localhost|internal|lan|home)(?::|$)/i.test(trimmed)
    );
  }
}

function errorDetail(value: unknown): string {
  if (!value) return "";
  if (typeof value === "string") return value;
  if (typeof value !== "object") return "";
  const record = value as Record<string, unknown>;
  const error = record.error;
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  if (typeof record.message === "string") return record.message;
  return "";
}

function openAiContent(data: OpenAIChatResponse): string {
  const content = data.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part.text === "string" ? part.text : ""))
      .join("");
  }
  return "";
}

export interface ChatOptions {
  provider?: LlmProvider;
  temperature?: number;
  /** Ollama only. OpenAI-compatible APIs do not have a per-request context size. */
  numCtx?: number;
  /** Ollama only. Used to send think:false to reasoning models. */
  disableThinking?: boolean;
  apiKey?: string;
}

export class LlmClient {
  constructor(
    private readonly host: string,
    private readonly model: string,
    private readonly options: ChatOptions = {},
  ) {}

  private get provider(): LlmProvider {
    return this.options.provider ?? "ollama";
  }

  private get apiKey(): string {
    return this.options.apiKey?.trim() ?? "";
  }

  private authHeaders(): Record<string, string> {
    return this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {};
  }

  async listModelInfos(): Promise<LlmModelInfo[]> {
    return this.provider === "openai" ? this.listOpenAiModels() : this.listOllamaModels();
  }

  private async listOllamaModels(): Promise<LlmModelInfo[]> {
    const response = await requestUrl({
      url: joinUrl(this.host, "/api/tags"),
      method: "GET",
      throw: false,
    });

    if (response.status < 200 || response.status >= 300) {
      throw new Error(`Ollama returned HTTP ${response.status}. Is it running at ${this.host}?`);
    }

    const data = (response.json ?? {}) as {
      models?: Array<{
        name?: string;
        remote_host?: string;
        size?: number;
        details?: { parameter_size?: string };
      }>;
    };

    return (data.models ?? [])
      .map((model) => ({
        name: model.name ?? "",
        remoteHost: model.remote_host,
        size: model.size,
        parameterSize: model.details?.parameter_size,
      }))
      .filter((model) => Boolean(model.name))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  private async listOpenAiModels(): Promise<LlmModelInfo[]> {
    const base = openAiBaseUrl(this.host);
    let response;

    try {
      response = await requestUrl({
        url: joinUrl(base, "/models"),
        method: "GET",
        headers: this.authHeaders(),
        throw: false,
      });
    } catch (error) {
      throw new Error(
        `Could not reach the OpenAI-compatible server at ${base}. (${String(error)})`,
      );
    }

    if (response.status < 200 || response.status >= 300) {
      const detail = errorDetail(response.json);
      throw new Error(
        `OpenAI-compatible server at ${base} returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
      );
    }

    const raw = response.json as unknown;
    const container =
      raw && typeof raw === "object" ? (raw as { data?: unknown; models?: unknown }) : {};
    const data = Array.isArray(raw) ? raw : (container.data ?? container.models ?? []);
    const list = Array.isArray(data) ? data : [];

    return list
      .map((entry) => {
        if (typeof entry === "string") return { name: entry };
        if (!entry || typeof entry !== "object") return { name: "" };
        const item = entry as { id?: unknown; name?: unknown };
        return {
          name:
            typeof item.id === "string"
              ? item.id
              : typeof item.name === "string"
                ? item.name
                : "",
        };
      })
      .filter((model) => Boolean(model.name))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async listModels(): Promise<string[]> {
    return (await this.listModelInfos()).map((model) => model.name);
  }

  /**
   * True when the configured model is remote. Ollama reports proxied models
   * through remote_host; OpenAI-compatible servers are classified by host.
   * A public hostname prompts for consent, while localhost and private/LAN
   * addresses do not.
   */
  async isRemoteModel(): Promise<boolean> {
    if (this.provider === "openai") return !isPrivateHost(this.host);

    try {
      const info = (await this.listModelInfos()).find((model) => model.name === this.model);
      return Boolean(info?.remoteHost) || /cloud/i.test(this.model);
    } catch {
      return /cloud|remote/i.test(this.model);
    }
  }

  async chat(
    messages: Array<{ role: string; content: string }>,
    format?: unknown,
  ): Promise<string> {
    return this.provider === "openai"
      ? this.openAiChat(messages, format)
      : this.ollamaChat(messages, format);
  }

  private async ollamaChat(
    messages: Array<{ role: string; content: string }>,
    format?: unknown,
  ): Promise<string> {
    const send = async (formatValue: unknown) => {
      const body: Record<string, unknown> = {
        model: this.model,
        messages,
        stream: false,
        options: {
          temperature: this.options.temperature ?? 0,
          ...(this.options.numCtx ? { num_ctx: this.options.numCtx } : {}),
        },
      };
      if (formatValue) body.format = formatValue;
      if (this.options.disableThinking) body.think = false;

      try {
        return await requestUrl({
          url: joinUrl(this.host, "/api/chat"),
          method: "POST",
          contentType: "application/json",
          body: JSON.stringify(body),
          throw: false,
        });
      } catch (error) {
        throw new Error(
          `Could not reach Ollama at ${this.host}. Start it with "ollama serve". (${String(error)})`,
        );
      }
    };

    let response = await send(format);
    // Older Ollama versions only understand format: "json", not a schema.
    if (response.status === 400 && format && typeof format === "object") {
      response = await send("json");
    }

    if (response.status < 200 || response.status >= 300) {
      const data = response.json as OllamaChatResponse | undefined;
      const detail = data?.error ? `: ${data.error}` : "";
      throw new Error(`Ollama returned HTTP ${response.status}${detail}`);
    }

    const data = (response.json ?? {}) as OllamaChatResponse;
    const content = data.message?.content ?? data.response ?? "";
    if (!content) throw new Error("Ollama returned an empty response.");
    return content;
  }

  private async openAiChat(
    messages: Array<{ role: string; content: string }>,
    format?: unknown,
  ): Promise<string> {
    const base = openAiBaseUrl(this.host);

    /*
     * Structured output support varies between OpenAI-compatible servers.
     * Try a JSON schema first, then the older json_object mode, then plain
     * prompting. A response is accepted only if its content parses as JSON.
     */
    const responseFormats: Array<Record<string, unknown> | undefined> = [];
    if (format && typeof format === "object") {
      responseFormats.push({
        type: "json_schema",
        json_schema: {
          name: "owa_response",
          schema: format,
        },
      });
      responseFormats.push({ type: "json_object" });
    }
    responseFormats.push(undefined);

    let lastStatus = 0;
    let lastDetail = "";

    for (const responseFormat of responseFormats) {
      const body: Record<string, unknown> = {
        model: this.model,
        messages,
        stream: false,
        temperature: this.options.temperature ?? 0,
      };
      if (responseFormat) body.response_format = responseFormat;

      let response;
      try {
        response = await requestUrl({
          url: joinUrl(base, "/chat/completions"),
          method: "POST",
          contentType: "application/json",
          headers: this.authHeaders(),
          body: JSON.stringify(body),
          throw: false,
        });
      } catch (error) {
        throw new Error(
          `Could not reach the OpenAI-compatible server at ${base}. (${String(error)})`,
        );
      }

      if (response.status >= 200 && response.status < 300) {
        const data = (response.json ?? {}) as OpenAIChatResponse;
        const content = openAiContent(data);
        if (content) {
          try {
            extractJson(content);
            return content;
          } catch {
            lastStatus = response.status;
            lastDetail = "response was not valid JSON";
            if (responseFormat) continue;
            break;
          }
        }

        lastStatus = response.status;
        lastDetail = "empty response";
        if (responseFormat) continue;
        break;
      }

      lastStatus = response.status;
      lastDetail = errorDetail(response.json);
      if (!responseFormat || ![400, 422].includes(response.status)) break;
    }

    throw new Error(
      `OpenAI-compatible server at ${base} returned HTTP ${lastStatus}${lastDetail ? `: ${lastDetail}` : ""}`,
    );
  }
}
