class ApiError extends Error {}

export async function post<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    signal,
  })
  const data = await response.json()
  if (!response.ok) throw new ApiError(data.error)
  return data as T
}

export function messageOf(error: unknown) {
  return error instanceof ApiError ? error.message : 'Связь с сервером прервалась. Попробуйте ещё раз.'
}
