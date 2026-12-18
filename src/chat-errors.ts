// Only known labels may cross into the host log or a toast. Server messages,
// transport exceptions, filenames and signed URLs can all contain credentials.
const labels = new Map([
  ['too_large', '请求过大'], ['rate_limited', '请求过于频繁'], ['timeout', '请求超时'],
  ['invalid_params', '请求参数无效'], ['unavailable', 'Worker 不可用'], ['unknown_method', 'Worker 版本不匹配'],
  ['not_permitted', '操作未获允许'], ['DataCloneError', '请求序列化失败'], ['AbortError', '操作已取消'],
  ['STORAGE_ERROR', '存储服务异常'], ['MEDIA_INVALID', '图片格式或大小不支持'],
  ['MEDIA_ACCESS_DENIED', '无权使用此图片'], ['PAYLOAD_TOO_LARGE', '图片过大'],
  ['SESSION_REVOKED', '请重新登录'], ['NOT_CONVERSATION_MEMBER', '已不在此会话中'],
  ['VALIDATION_ERROR', '服务器参数校验失败'], ['RATE_LIMITED', '服务器限流'],
  ['fetch failed', '网络连接失败'], ['TypeError', '数据类型错误'], ['RangeError', '数据范围错误'],
  ['action_failed', '请查看插件日志'], ['invalid_request', '请求格式错误'], ['cancelled', '操作已取消'],
])
const safeMessages = new Set([
  ...labels.values(), '请先登录', '登录状态已更改', '请重新粘贴图片', '图片格式不支持', '图片类型不匹配',
  '无效图片', '请重新发送图片', '图片超过 15 MiB', '未收到图片 ID', '未识别的错误',
  '表情包不能超过 5 MiB', '表情包仅支持 PNG、GIF、WebP 和 JPEG',
])

export function chatFailure(error: unknown) {
  const cause = error as { message?: string; name?: string; code?: string }
  const message = cause?.message ?? ''
  if (safeMessages.has(message)) return message
  return labels.get(cause?.code ?? '') ?? labels.get(message) ?? labels.get(cause?.name ?? '') ?? '未识别的错误'
}
