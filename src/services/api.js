export async function authenticatedRequest(path, user, options = {}) {
  if (!user) throw new Error('Vui lòng đăng nhập để tiếp tục.')

  const token = await user.getIdToken()
  const response = await fetch(path, {
    ...options,
    headers: {
      ...options.headers,
      Authorization: `Bearer ${token}`,
    },
  })
  const result = await response.json()

  if (!response.ok) {
    const error = new Error(result.error || 'Không thể hoàn tất yêu cầu.')
    error.status = response.status
    error.code = result.code
    error.responseBody = result
    throw error
  }

  return result
}
