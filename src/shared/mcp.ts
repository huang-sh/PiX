export type McpScope = "global" | "project";

export interface McpConfigFile {
  path: string;
  text: string;
  /** null identifies a file that does not exist yet. */
  revision: string | null;
}

export interface McpServerSummary {
  name: string;
  scope: McpScope | "builtin";
  source: string;
  transport: "stdio" | "http";
  enabled: boolean;
  exposure: "codemode" | "deferred" | "direct" | "hidden";
  oauth: boolean;
}

export interface McpConfigBundle {
  global: McpConfigFile;
  project: McpConfigFile | null;
  servers: McpServerSummary[];
  errors: string[];
}

export type McpConnectionTest =
  | { kind: "connected"; tools: Array<{ name: string; description: string }>; resources: boolean }
  | { kind: "needs-auth"; message: string }
  | { kind: "failed"; message: string }
  | { kind: "disabled" };
