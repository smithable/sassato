// Three requests to S3 or a store that speaks its protocol, signed as AWS describes (Signature Version 4).
import { createHash, createHmac } from 'node:crypto';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { check } from './errors.js';

export interface Access { id: string; secret: string; token?: string; region: string; endpoint?: string }
export interface Bucket { name: string; prefix: string; access: Access }
export class S3Error extends Error { constructor(message: string, readonly status: number) { super(message); } }

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
const hmac = (key: string | Buffer, value: string): Buffer => createHmac('sha256', key).update(value).digest();
const encoded = (path: string): string => path.split('/').map((part) => encodeURIComponent(part).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)).join('/');

export function authorization(access: Access, method: string, path: string, headers: Record<string, string>, at: string): string {
  const names = Object.keys(headers).map((name) => name.toLowerCase()).sort(), values = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value.trim()]));
  const canonical = [method, encoded(path), '', ...names.map((name) => `${name}:${values[name]}`), '', names.join(';'), values['x-amz-content-sha256']].join('\n');
  const day = at.slice(0, 8), scope = `${day}/${access.region}/s3/aws4_request`, text = ['AWS4-HMAC-SHA256', at, scope, sha256(canonical)].join('\n');
  const key = ['s3', 'aws4_request'].reduce((made, part) => hmac(made, part), hmac(hmac(`AWS4${access.secret}`, day), access.region));
  return `AWS4-HMAC-SHA256 Credential=${access.id}/${scope}, SignedHeaders=${names.join(';')}, Signature=${hmac(key, text).toString('hex')}`;
}

/** The usual AWS variables; no profile or other source is looked for. */
export function bucketFrom(address: string, env: NodeJS.ProcessEnv = process.env): Bucket {
  const [, name, prefix = ''] = /^s3:\/\/([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])(?:\/(.*))?$/.exec(address) ?? [];
  check(name, 'Give the bucket as s3://NAME/FOLDER');
  const { AWS_ACCESS_KEY_ID: id, AWS_SECRET_ACCESS_KEY: secret, AWS_SESSION_TOKEN: token } = env, region = env.AWS_REGION || env.AWS_DEFAULT_REGION, endpoint = env.AWS_ENDPOINT_URL_S3 || undefined;
  check(id && secret && region, 'S3 needs AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and AWS_REGION in the environment', 3);
  const url = endpoint === undefined ? undefined : URL.parse(endpoint);
  check(url === undefined || url && (url.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(url.hostname)), 'AWS_ENDPOINT_URL_S3 must use https');
  return { name, prefix: prefix.replace(/\/+$/, ''), access: { id, secret, token: token || undefined, region, endpoint } };
}

async function send(bucket: Bucket, method: 'GET' | 'PUT' | 'DELETE', key: string, body: Buffer): Promise<Buffer> {
  const { access, name } = bucket, own = !access.endpoint && !name.includes('.');
  const base = new URL(access.endpoint ?? `https://${own ? `${name}.` : ''}s3.${access.region}.amazonaws.com`), path = `${own ? '' : `/${name}`}/${[bucket.prefix, key].filter(Boolean).join('/')}`;
  const at = new Date().toISOString().replace(/[-:]|\.\d+/g, '');
  const headers: Record<string, string> = { host: base.host, 'x-amz-content-sha256': sha256(body), 'x-amz-date': at, ...(access.token ? { 'x-amz-security-token': access.token } : {}) };
  const signed = { ...headers, authorization: authorization(access, method, path, headers, at), 'content-length': String(body.length) };
  return new Promise((resolve, reject) => {
    const req = (base.protocol === 'https:' ? https : http)({ host: base.hostname, port: base.port || undefined, method, path: encoded(path), headers: signed }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (part) => parts.push(part));
      res.on('error', reject);
      res.on('end', () => {
        const content = Buffer.concat(parts), status = res.statusCode!;
        if (status < 300) return resolve(content);
        reject(new S3Error(`S3 answered ${status} ${/<Code>(\w+)<\/Code>/.exec(content.toString('utf8', 0, 2000))?.[1] ?? ''}`.trim(), status));
      });
    });
    req.setTimeout(60_000, () => req.destroy(new Error('S3 did not answer')));
    req.on('error', reject);
    req.end(body);
  });
}
async function retried(bucket: Bucket, method: 'GET' | 'PUT' | 'DELETE', key: string, body: Buffer = Buffer.alloc(0)): Promise<Buffer> {
  for (let attempt = 1; ; attempt++) {
    try { return await send(bucket, method, key, body); }
    catch (error) {
      if (attempt === 4 || error instanceof S3Error && error.status < 500 && error.status !== 429) throw error;
      await new Promise((resolve) => { setTimeout(resolve, 500 * 2 ** attempt); });
    }
  }
}
export const put = async (bucket: Bucket, key: string, body: Buffer): Promise<void> => { await retried(bucket, 'PUT', key, body); };
export const get = (bucket: Bucket, key: string): Promise<Buffer> => retried(bucket, 'GET', key);
export const remove = async (bucket: Bucket, key: string): Promise<void> => { await retried(bucket, 'DELETE', key); };
