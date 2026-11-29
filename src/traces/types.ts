export interface TraceTurn {
  role: "user" | "assistant";
  content: string;
  tool_calls?: { name: string; input: string; output: string }[];
  timestamp?: string;
}

export interface AgentTrace {
  agent: string;
  turns: TraceTurn[];
  token_usage?: { input: number; output: number };
  trace_quality: "full" | "good" | "partial" | "minimal";
  model_raw?: string;
  model_provider?: string;
}

export interface AgentDetection {
  agent: "claude-code" | "cursor" | "codex" | "unknown";
  confidence: "high" | "medium" | "low";
  trace: AgentTrace | null;
  /** Sessions linked to the workspace by the kodwai plugin or the CLI (not uploaded). */
  linked_sessions?: number;
  /** Why no trace was found, for the CLI to print (not uploaded). */
  notes?: string[];
}
