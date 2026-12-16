const production = process.env.NODE_ENV === 'production'

/** Public origin of this API, as AI clients reach it. Used for OAuth metadata and the MCP URL. */
export function publicApiUrl(): string {
  const fallback = production ? 'https://api.uniqube3d.co' : `http://localhost:${process.env.PORT || 4000}`
  return (process.env.PUBLIC_API_URL || fallback).replace(/\/+$/, '')
}

/** Public origin of the UniQube web app, where a person approves an AI connection. */
export function appUrl(): string {
  const fallback = production ? 'https://uniqube3d.co' : 'http://localhost:3000'
  return (process.env.APP_URL || fallback).replace(/\/+$/, '')
}

export function mcpUrl(): string {
  return `${publicApiUrl()}/mcp`
}
