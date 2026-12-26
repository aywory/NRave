export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly path: string) {
    super(message)
  }
}

let connectionId: string | undefined

export function setRoomConnection(id?: string) {
  connectionId = id
}

export function roomHeaders(): Record<string, string> {
  return connectionId ? { 'X-Nrave-Connection': connectionId } : {}
}

export async function post<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(path.startsWith('/api/rooms/') && roomHeaders()) },
    body: JSON.stringify(body ?? {}),
    signal,
  })
  const data = await response.json()
  if (!response.ok) throw new ApiError(data.error, response.status, path)
  return data as T
}

export function messageOf(error: unknown) {
  return error instanceof ApiError ? error.message : 'Связь с сервером прервалась. Попробуйте ещё раз.'
}
