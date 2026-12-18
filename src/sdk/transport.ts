// Orca runs the worker on its own Node runtime with a native WebSocket.
export function openSocket(url: string) { return new WebSocket(url) }
