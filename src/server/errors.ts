/** An expected failure with a stable code. The API and the MCP server both turn it into a clean response. */
export class AppError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
    public details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}
