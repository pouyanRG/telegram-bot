/** انبار فایل مستر روی هر سرویس سازگار با S3 (Cloudflare R2، Supabase Storage، AWS S3…). */
import { AwsClient } from "aws4fetch";

type StorageConfig = { baseUrl: string; client: AwsClient };

function storageConfig(): StorageConfig | null {
  const endpoint = process.env.MASTER_STORE_ENDPOINT?.trim().replace(/\/+$/, "");
  const bucket = process.env.MASTER_STORE_BUCKET?.trim();
  const accessKeyId = process.env.MASTER_STORE_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.MASTER_STORE_SECRET_ACCESS_KEY?.trim();
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  return {
    baseUrl: `${endpoint}/${bucket}`,
    client: new AwsClient({
      accessKeyId,
      secretAccessKey,
      service: "s3",
      region: process.env.MASTER_STORE_REGION?.trim() || "auto",
      retries: 2,
    }),
  };
}

export function isMasterStorageConfigured(): boolean {
  return storageConfig() !== null;
}

function requireStorage(): StorageConfig {
  const config = storageConfig();
  if (!config) throw new Error("MASTER_STORE_* environment variables are not configured");
  return config;
}

export async function putMasterObject(
  key: string,
  body: Buffer,
  contentType: string,
  signal?: AbortSignal
): Promise<void> {
  const { baseUrl, client } = requireStorage();
  const response = await client.fetch(`${baseUrl}/${key}`, {
    method: "PUT",
    body: new Uint8Array(body),
    headers: { "Content-Type": contentType, "Content-Length": String(body.length) },
    signal,
  });
  if (!response.ok) {
    throw new Error(`master upload failed (${response.status}): ${(await response.text()).slice(0, 200)}`);
  }
}

/** لینک موقت؛ امضا محلی است و درخواست شبکه ندارد. */
export async function presignMasterObject(key: string, expiresSec = 900): Promise<string> {
  const { baseUrl, client } = requireStorage();
  const signed = await client.sign(`${baseUrl}/${key}?X-Amz-Expires=${expiresSec}`, { aws: { signQuery: true } });
  return signed.url;
}
