import { requestUrl } from "obsidian";

interface ChatResponse {
  message?: { role: string; content: string };
  response?: string;
  error?: string;
}

export interface OllamaModelInfo {
  name: string;
  remoteHost?: string;
  size?: number;
  parameterSize?: string;
}

function joinUrl(host: string, path: string): string {
  const trimmed = host.replace(/\/+$/, "");
  return `${trimmed}${path}`;
}

export interface ChatOptions {
  temperature?: number;
  numCtx?: number;
  disableThinking?: boolean;
}

export class OllamaClient {
  constructor(
    private readonly host: string,
    private readonly model: string,
    private readonly options: ChatOptions = {},
  ) {}

  async listModelInfos(): Promise<OllamaModelInfo[]> {
    const response = await requestUrl({
      url: joinUrl(this.host, "/api/tags"),
      method: "GET",
      throw: false,
    });

    if (response.status < 200 || response.status >= 300) {
      throw new Error(`Ollama returned HTTP ${response.status}. Is it running at ${this.host}?`);
    }

    const data = response.json as {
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

  async listModels(): Promise<string[]> {
    return (await this.listModelInfos()).map((model) => model.name);
  }

  /**
   * True when the configured model is proxied through an external provider.
   * Falls back to the model name if the server cannot be queried.
   */
  async isRemoteModel(): Promise<boolean> {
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
      const data = response.json as ChatResponse | undefined;
      const detail = data?.error ? `: ${data.error}` : "";
      throw new Error(`Ollama returned HTTP ${response.status}${detail}`);
    }

    const data = response.json as ChatResponse;
    const content = data.message?.content ?? data.response ?? "";
    if (!content) throw new Error("Ollama returned an empty response.");
    return content;
  }
}
