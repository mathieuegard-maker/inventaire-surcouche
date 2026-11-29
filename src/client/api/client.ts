// src/client/api/client.ts
// Client HTTP centralisé V2 : cookie HttpOnly automatique, gestion erreurs structurées et détection offline.

export class ApiClientError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
  }
}

export async function apiRequest<T>(
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
    body?: unknown;
    timeoutMs?: number;
  } = {}
): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 12000);

  try {
    const res = await fetch(path, {
      method: options.method ?? 'GET',
      credentials: 'include',
      headers: options.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal
    });

    const data = (await res.json().catch(() => ({}))) as {
      error?: { code?: string; name?: string; message?: string; issues?: Array<{ message?: string }> };
    } & T;

    if (!res.ok) {
      const rawMsg = data?.error?.message || '';
      const isZodPayload =
        data?.error?.name === 'ZodError' ||
        Array.isArray(data?.error?.issues) ||
        (rawMsg.startsWith('[') && rawMsg.includes('"code"') && rawMsg.includes('"path"'));
      const cleanMessage = isZodPayload
        ? 'Données invalides ou incomplètes. Vérifiez votre saisie puis réessayez.'
        : rawMsg || `Erreur HTTP ${res.status}`;
      throw new ApiClientError(
        res.status,
        data?.error?.code || (isZodPayload ? 'VALIDATION_ERROR' : 'HTTP_ERROR'),
        cleanMessage
      );
    }

    return data;
  } catch (err) {
    if (err instanceof ApiClientError) throw err;
    throw new ApiClientError(0, 'NETWORK_ERROR', 'Serveur inaccessible ou connexion interrompue.');
  } finally {
    clearTimeout(timeout);
  }
}

function extractFilenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const utf8Match = header.match(/filename\*=UTF-8''([^;\n]+)/i);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim());
    } catch {
      // fallback ci-dessous
    }
  }
  const plainMatch = header.match(/filename="?([^";\n]+)"?/i);
  return plainMatch?.[1]?.trim() || fallback;
}

/**
 * Télécharge un fichier renvoyé par l'API (CSV, JSON, etc.) via fetch + Blob,
 * sans jamais déclencher de navigation top-level (évite l'interception PWA / préserve l'état SPA).
 */
export async function apiDownloadFile(
  path: string,
  fallbackFilename: string,
  options: { timeoutMs?: number } = {}
): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 60000);

  try {
    const res = await fetch(path, {
      method: 'GET',
      credentials: 'include',
      signal: controller.signal
    });

    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as {
        error?: { code?: string; message?: string };
      };
      throw new ApiClientError(
        res.status,
        data?.error?.code || 'HTTP_ERROR',
        data?.error?.message || `Erreur HTTP ${res.status}`
      );
    }

    const blob = await res.blob();
    const filename = extractFilenameFromDisposition(res.headers.get('content-disposition'), fallbackFilename);
    const objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = filename;
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
  } catch (err) {
    if (err instanceof ApiClientError) throw err;
    throw new ApiClientError(0, 'NETWORK_ERROR', 'Serveur inaccessible ou connexion interrompue.');
  } finally {
    clearTimeout(timeout);
  }
}
