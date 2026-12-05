export function buildTabShareMessage(backendUrl: string, shareId: string): string {
  const base = backendUrl.replace(/\/+$/, "");
  return `User has shared tab ${base}/tab/${shareId}`;
}
