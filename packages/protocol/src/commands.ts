import { z } from "zod";

export const BrowserSnapshotCommandSchema = z.object({
  type: z.literal("browser_snapshot"),
  onlyInteractive: z.boolean().optional(),
  includePatterns: z.array(z.string()).optional(),
});

export const BrowserClickCommandSchema = z.object({
  type: z.literal("browser_click"),
  element: z.string().min(1),
  ref: z.string().min(1),
  doubleClick: z.boolean().optional(),
});

export const BrowserHoverCommandSchema = z.object({
  type: z.literal("browser_hover"),
  element: z.string().min(1),
  ref: z.string().min(1),
});

export const BrowserDragCommandSchema = z.object({
  type: z.literal("browser_drag"),
  startElement: z.string().min(1),
  startRef: z.string().min(1),
  endElement: z.string().min(1),
  endRef: z.string().min(1),
});

export const BrowserSelectOptionCommandSchema = z.object({
  type: z.literal("browser_select_option"),
  element: z.string().min(1),
  ref: z.string().min(1),
  values: z.array(z.string()),
});

export const BrowserTypeCommandSchema = z.object({
  type: z.literal("browser_type"),
  element: z.string().min(1),
  ref: z.string().min(1),
  text: z.string(),
  submit: z.boolean().optional(),
  slowly: z.boolean().optional(),
});

export const BrowserPressKeyCommandSchema = z.object({
  type: z.literal("browser_press_key"),
  key: z.string().min(1),
});

export const BrowserNavigateCommandSchema = z.object({
  type: z.literal("browser_navigate"),
  url: z
    .string()
    .url()
    .refine((value) => {
      const parsed = new URL(value);
      return parsed.protocol === "https:" || parsed.protocol === "http:";
    }, "Only http: and https: URLs are allowed"),
});

export const BrowserNavigateBackCommandSchema = z.object({
  type: z.literal("browser_navigate_back"),
});

export const BrowserNavigateForwardCommandSchema = z.object({
  type: z.literal("browser_navigate_forward"),
});

export const BrowserTakeScreenshotCommandSchema = z.object({
  type: z.literal("browser_take_screenshot"),
  raw: z.boolean().optional(),
});

export const BrowserWaitForCommandSchema = z
  .object({
    type: z.literal("browser_wait_for"),
    time: z.number().min(0).max(30).optional(),
    text: z.string().min(1).optional(),
    textGone: z.string().min(1).optional(),
  })
  .refine((val) => val.time !== undefined || Boolean(val.text) || Boolean(val.textGone), {
    message: "Either time, text, or textGone must be provided",
  });

export const BrowserEvaluateCommandSchema = z.object({
  type: z.literal("browser_evaluate"),
  function: z.string().min(1),
  element: z.string().optional(),
  ref: z.string().optional(),
});

export const TabCommandSchema = z.discriminatedUnion("type", [
  BrowserSnapshotCommandSchema,
  BrowserClickCommandSchema,
  BrowserHoverCommandSchema,
  BrowserDragCommandSchema,
  BrowserSelectOptionCommandSchema,
  BrowserTypeCommandSchema,
  BrowserPressKeyCommandSchema,
  BrowserNavigateCommandSchema,
  BrowserNavigateBackCommandSchema,
  BrowserNavigateForwardCommandSchema,
  BrowserTakeScreenshotCommandSchema,
  BrowserWaitForCommandSchema,
  BrowserEvaluateCommandSchema,
]);

export type TabCommand = z.infer<typeof TabCommandSchema>;

export const SnapshotResultSchema = z.object({
  type: z.literal("snapshot"),
  url: z.string(),
  title: z.string(),
  yaml: z.string(),
  note: z.string().optional(),
});

export const ScreenshotResultSchema = z.object({
  type: z.literal("screenshot"),
  mimeType: z.enum(["image/png", "image/jpeg"]),
  base64: z.string(),
});

export const EvaluateResultSchema = z.object({
  type: z.literal("evaluate"),
  valueJson: z.string(),
});

export const NavigatedResultSchema = z.object({
  type: z.literal("navigated"),
  url: z.string().optional(),
  activeTabGrantRevoked: z.literal(true),
  note: z.string(),
});

export const TabCommandResultSchema = z.discriminatedUnion("type", [
  SnapshotResultSchema,
  ScreenshotResultSchema,
  EvaluateResultSchema,
  NavigatedResultSchema,
]);

export type TabCommandResult = z.infer<typeof TabCommandResultSchema>;

export const CommandErrorCodeSchema = z.enum([
  "ACTIVE_TAB_REQUIRED",
  "E2EE_REQUIRED",
  "RESTRICTED_URL",
  "TAB_NOT_FOUND",
  "ELEMENT_NOT_FOUND",
  "EXTENSION_OFFLINE",
  "EXTENSION_DISCONNECTED",
  "COMMAND_TIMEOUT",
  "INVALID_COMMAND",
  "EVAL_ERROR",
  "EXECUTION_FAILED",
]);

export type CommandErrorCode = z.infer<typeof CommandErrorCodeSchema>;

export const CommandErrorSchema = z.object({
  code: CommandErrorCodeSchema,
  message: z.string(),
});

export type CommandError = z.infer<typeof CommandErrorSchema>;

export const ExecuteCommandRequestSchema = z.object({
  tabKey: z.string().min(1).optional(),
  timeoutMs: z.number().int().min(1_000).max(60_000).optional(),
  command: TabCommandSchema,
});

export type ExecuteCommandRequest = z.infer<typeof ExecuteCommandRequestSchema>;
