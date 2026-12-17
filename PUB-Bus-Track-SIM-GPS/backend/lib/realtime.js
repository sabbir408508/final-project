let io = null;

export function setRealtimeServer(server) {
  io = server;
}

export function emitRealtime(event, payload) {
  if (!io) return;
  io.emit(event, payload);
}

export function getRealtimeServer() {
  return io;
}
