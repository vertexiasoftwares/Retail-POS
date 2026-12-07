import v1HealthHandler from '../v1/health.js'
import type { ApiRequest, ApiResponse } from '../v1/_lib/http.js'

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  await v1HealthHandler(req, res)
}
