import type { Contact } from './chat-protocol.ts'
import type { ConversationSummary, Friend, Message, User, UserProfileUpdate } from './sdk/types.ts'

// The worker cache and the open panel hold independent copies of the same rooms.
type People = { me?: User; friends: Contact[] }

function renameMember(people: People, room: ConversationSummary, id: string, name: string, fromMessage = false) {
  const member = room.members.find(m => m.user_id === id)
  if (!member || (fromMessage && member.display_name === name)) return false
  if (room.type === 'dm' && id !== people.me?.id) {
    const friend = people.friends.find(f => f.user_id === id)
    // During cached startup the address book is still empty. Keep a custom title.
    const customTitle = friend ? !!friend.remark?.trim() : !!room.title && room.title !== member.display_name
    if (!customTitle) room.title = name
  }
  member.display_name = name
  return true
}

export function backfillMember(people: People, room: ConversationSummary, message: Message) {
  const { sender, sender_id } = message
  return sender && renameMember(people, room, sender.id ?? sender_id, sender.display_name, true)
}

export function renameSender(message: Message, user: UserProfileUpdate) {
  if ((message.sender.id ?? message.sender_id) !== user.id) return false
  message.sender.display_name = user.display_name
  return true
}

export function updateUser(people: People, rooms: ConversationSummary[], user: UserProfileUpdate) {
  if (people.me?.id === user.id) people.me.display_name = user.display_name
  const friend = people.friends.find(f => f.user_id === user.id)
  if (friend) friend.display_name = user.display_name
  for (const room of rooms) {
    renameMember(people, room, user.id, user.display_name)
    if (room.last_message) renameSender(room.last_message, user)
  }
}

export function updateFriend(people: People, rooms: ConversationSummary[], friend: Friend) {
  const index = people.friends.findIndex(f => f.user_id === friend.user_id)
  if (index === -1) people.friends.push(friend)
  else people.friends[index] = friend
  for (const room of rooms) {
    if (room.type === 'dm' && room.members.some(m => m.user_id === friend.user_id)) {
      room.title = friend.remark.trim() || friend.display_name
    }
  }
}
