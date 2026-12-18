import type {
  ConnectionState, ConversationMember, ConversationSummary, Friend, FriendRequest, FriendResponse,
  Message, MessagePage, MessageQuery, ReadResult, SaveStickerResponse, Sticker, User, UserEvents, UserMessage,
} from './sdk/types.ts'

export type Contact = Pick<Friend, 'user_id' | 'username' | 'display_name' | 'type' | 'online'> & { remark?: string }
export type Contacts = { friends: Contact[]; bots: Contact[]; incoming: FriendRequest[]; outgoing: FriendRequest[] }
export type SignedIn = Contacts & {
  status: 'signedIn'
  me: User
  conversations: ConversationSummary[]
  pendingCount: number
  ws: ConnectionState
}
export type CachedBootstrap = SignedIn & { selected: string; page?: MessagePage }
export type Bootstrap = { status: 'signedOut' } | SignedIn
export type ImagePart = {
  convId: string
  filename: string
  mimeType: string
  uploadId: string
  offset: number
  data: string
  final: boolean
}

// Orca allows 64 KiB for a panel request, versus 1 MiB for its result.
// These are base64 character counts. Leave room for names and the RPC envelope.
export const imageChunk = 60 * 1024
export const imageDownloadChunk = 192 * 1024
export const videoLimit = 200 * 1024 * 1024
export const uploadLimit = 15 * 1024 * 1024
export const stickerLimit = 5 * 1024 * 1024
export const attachmentLimit = 9
export const stickerTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
export const imageTypes = [...stickerTypes, 'image/heic']
export type ClipboardImage = { clipboardId: string; preview: string }
export type ImageUpload = ImagePart | { clipboardId: string }

export function checkSticker(mime: string, size: number) {
  if (size > stickerLimit) throw new Error('表情包不能超过 5 MiB')
  if (!size || !stickerTypes.includes(mime)) throw new Error('表情包仅支持 PNG、GIF、WebP 和 JPEG')
}

export function imageFilename(value: string, mime: string) {
  const name = value.trim()
  return name && Array.from(name).length <= 255 ? name : 'clipboard.' + mime.slice(6)
}

// The frame and worker both check the actual bytes. Never reflect arbitrary MIME strings into data URLs.
export function imageMime(bytes: Uint8Array) {
  const header = String.fromCharCode(...bytes.subarray(0, 12))
  if (header.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png'
  if (header.startsWith('\xff\xd8\xff')) return 'image/jpeg'
  if (/^GIF8[79]a/.test(header)) return 'image/gif'
  if (header.startsWith('RIFF') && header.slice(8) === 'WEBP') return 'image/webp'
  if (/^ftyp(heic|heix|mif1)/.test(header.slice(4))) return 'image/heic'
}

type Events = Omit<UserEvents, 'error'> & { signedOut: null; reload: null }
export type ChatEvent = { [K in keyof Events]: { event: K; data: Events[K] } }[keyof Events]

declare module 'orca' {
  interface PluginRequests {
    'chat.getBootstrap': { output: Bootstrap }
    'chat.getCachedBootstrap': { output: CachedBootstrap | null }
    'chat.cachedMessages': { input: { convId: string }; output: MessagePage }
    'chat.syncRoom': { input: { convId: string; cursor: number }; output: MessagePage }
    'chat.loginKey': { input: { accessKey: string }; output: Bootstrap }
    'chat.logout': { output: null }
    'chat.listContacts': { output: Contacts }
    'chat.searchUsers': { input: { q: string }; output: User[] }
    'chat.sendFriendRequest': { input: { userId: string; greeting?: string }; output: FriendResponse }
    'chat.respondFriendRequest': { input: { id: string; accept: boolean }; output: FriendResponse }
    'chat.removeFriend': { input: { userId: string }; output: null }
    'chat.openDM': { input: { peerId: string }; output: ConversationSummary }
    'chat.createGroup': { input: { title: string; memberIds: string[] }; output: ConversationSummary }
    'chat.addGroupMembers': { input: { convId: string; memberIds: string[] }; output: ConversationMember[] }
    'chat.listMessages': { input: { convId: string } & MessageQuery; output: MessagePage }
    'chat.sendMessage': { input: { convId: string; payload: UserMessage }; output: Message }
    'chat.recallMessage': { input: { convId: string; msgId: string }; output: Message }
    'chat.markRead': { input: { convId: string; seq: number }; output: ReadResult }
    'chat.sendTyping': { input: { convId: string; isTyping: boolean }; output: boolean }
    'chat.uploadImage': { input: ImagePart; output: Message | null }
    'chat.readClipboardImages': { input: { limit: number }; output: ClipboardImage[] }
    'chat.discardClipboardImages': { input: { ids: string[] }; output: null }
    'chat.uploadAttachment': { input: ImageUpload; output: string | null }
    'chat.listStickers': { output: Sticker[] }
    'chat.saveSticker': { input: { mediaId: string; label?: string }; output: SaveStickerResponse }
    'chat.deleteSticker': { input: { stickerId: string }; output: null }
    'chat.uploadSticker': { input: ImageUpload; output: Sticker | null }
    'chat.getImageData': { input: { mediaId: string; offset?: number }; output: { data: string; total: number } }
    'chat.getVideoData': { input: { mediaId: string; offset: number }; output: { data: string; total: number } }
    'chat.getVideoUrl': { input: { mediaId: string }; output: string }
    'chat.getWorkspaceContext': { output: string }
  }
  interface PluginPanelEvents {
    chat: ChatEvent
  }
}
