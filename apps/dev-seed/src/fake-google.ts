import { driveFiles, pdf, type DriveFile } from './sample-files.ts';

export const fakeGoogleToken = 'tulipfarm-seed-google-token';
export const fakeGoogleEmail = 'dev@tulipfarm.test';

const missing = () => Response.json({ error: { errors: [{ reason: 'notFound' }] } }, { status: 404 });
const bytes = (content: Uint8Array, type: string) =>
  new Response(new Uint8Array(content), { headers: { 'content-type': type } });
const metadata = (file: DriveFile) => ({
  id: file.id,
  name: file.name,
  mimeType: file.mimeType,
  modifiedTime: file.modifiedTime,
  viewedByMeTime: file.modifiedTime,
  version: '1',
  trashed: false,
  shared: file.owner !== 'Dev User',
  owners: [{ displayName: file.owner, me: file.owner === 'Dev User' }],
  capabilities: { canDownload: true, canCopy: true },
  ...(file.bytes ? { size: String(file.bytes.byteLength) } : {}),
});
const words = (value: string) => value.toLowerCase().split(/[^\p{L}\p{N}]+/u);

function list(url: URL) {
  const query = url.searchParams.get('q') ?? '';
  const name = /name contains '((?:\\.|[^'\\])*)'/.exec(query)?.[1]?.replace(/\\(.)/g, '$1');
  const terms = name ? words(name).filter(Boolean) : [];
  const nested = query.includes(' in parents') && !query.includes("'root' in parents");
  const found = driveFiles
    .filter(file => !nested && (!query.includes('sharedWithMe = true') || file.owner !== 'Dev User'))
    .filter(file => terms.every(term => words(file.name).some(word => word.startsWith(term))))
    .sort((a, b) => b.modifiedTime.localeCompare(a.modifiedTime));
  const start = Number(url.searchParams.get('pageToken') ?? 0);
  const end = start + Number(url.searchParams.get('pageSize') ?? 100);
  return Response.json({
    files: found.slice(start, end).map(metadata),
    ...(end < found.length ? { nextPageToken: String(end) } : {}),
  });
}

function driveFile(url: URL, id: string, action: string | undefined) {
  const file = driveFiles.find(item => item.id === id);
  if (!file) return missing();
  if (action === 'export') {
    const type = url.searchParams.get('mimeType') ?? '';
    if (type === 'application/pdf') return bytes(pdf(`${file.name}\n\n${file.text}`), type);
    if (type === 'text/plain' || type === 'text/csv') return bytes(Buffer.from(file.text), type);
    return Response.json({ error: { errors: [{ reason: 'fileNotExportable' }] } }, { status: 403 });
  }
  if (url.searchParams.get('alt') === 'media') return file.bytes ? bytes(file.bytes, file.mimeType) : missing();
  return Response.json(metadata(file));
}

function spreadsheet(id: string, range: string | undefined) {
  const file = driveFiles.find(item => item.id === id && item.mimeType === 'application/vnd.google-apps.spreadsheet');
  if (!file) return missing();
  const values = file.text.split('\n').map(row => row.split(','));
  if (range) {
    const [, column = 'A', row = '1'] = /!([A-Z]+)(\d+)/.exec(range) ?? [];
    const visible = column === 'A' ? values.slice(Number(row) - 1) : [];
    return Response.json({ range, majorDimension: 'ROWS', values: visible });
  }
  return Response.json({
    spreadsheetId: id,
    properties: { title: file.name },
    sheets: [
      {
        properties: {
          sheetId: 0,
          title: 'Sheet1',
          index: 0,
          sheetType: 'GRID',
          gridProperties: { rowCount: values.length, columnCount: values[0]!.length },
        },
      },
    ],
  });
}

export function fakeGoogleResponse(url: URL): Response {
  const path = url.pathname.split('/').map(decodeURIComponent);
  if (url.hostname === 'openidconnect.googleapis.com')
    return Response.json({ sub: 'tulipfarm-seed-google', email: fakeGoogleEmail, email_verified: true });
  if (url.hostname === 'sheets.googleapis.com')
    return spreadsheet(path[3] ?? '', path[4] === 'values' ? path[5] : undefined);
  if (url.hostname === 'www.googleapis.com' && url.pathname.startsWith('/drive/v3/files'))
    return path[4] ? driveFile(url, path[4], path[5]) : list(url);
  return missing();
}
