export function buildTabShareUrl(backendUrl: string, shareId: string): string {
  return `${backendUrl.replace(/\/+$/, "")}/tab/${shareId}`;
}

export function buildTabShareMessage(backendUrl: string, shareId: string): string {
  return `User has shared tab ${buildTabShareUrl(backendUrl, shareId)}`;
}

export function buildEncryptedTabShareCommand(shareId: string): string {
  return `loopin snapshot --tab ${shareId}`;
}

export function buildEncryptedTabShareMessage(shareId: string): string {
  return `User has shared encrypted tab ${shareId} (run: ${buildEncryptedTabShareCommand(shareId)})`;
}
