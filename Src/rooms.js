const rooms = new Map();

function createRoom(roomId, router) {
  if (rooms.has(roomId)) {
    return rooms.get(roomId);
  }

  const room = {
    id: roomId,
    router,
    peers: new Map(),
  };

  rooms.set(roomId, room);

  console.log(`Room created: ${roomId}`);

  return room;
}

function getRoom(roomId) {
  return rooms.get(roomId);
}

function deleteRoom(roomId) {
  const room = rooms.get(roomId);

  if (!room) {
    return;
  }

  if (room.peers.size === 0) {
    rooms.delete(roomId);

    console.log(`Room deleted: ${roomId}`);
  }
}

function getRooms() {
  return rooms;
}

module.exports = {
  createRoom,
  getRoom,
  deleteRoom,
  getRooms,
};