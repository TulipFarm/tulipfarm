import { crc32, deflateSync } from 'node:zlib';

export type SampleFile = { name: string; mediaType: string; content: Buffer };

const csv = (rows: (string | number)[][]) => Buffer.from(`${rows.map(row => row.join(',')).join('\n')}\n`);
const escapePdf = (line: string) => line.replace(/[\\()]/g, '\\$&').replace(/[^\x20-\x7e]/g, '-');

export function pdf(text: string) {
  const lines = text.split('\n').map(line => `(${escapePdf(line)}) Tj T*`);
  const stream = `BT /F1 12 Tf 16 TL 56 780 Td ${lines.join('\n')} ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const start = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

export function png(red: number, green: number, blue: number, width = 480, height = 320) {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc(height * (width * 3 + 1));
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const shade = 0.6 + (0.4 * (x + y)) / (width + height);
      rows.set([red * shade, green * shade, blue * shade], y * (width * 3 + 1) + 1 + x * 3);
    }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const markdown = (name: string, text: string): SampleFile => ({
  name,
  mediaType: 'text/markdown',
  content: Buffer.from(`# ${name.replace(/\.md$/, '')}\n\n${text}\n`),
});
const document = (name: string, text: string): SampleFile => ({
  name,
  mediaType: 'application/pdf',
  content: pdf(`${name.replace(/\.pdf$/, '')}\n\n${text}`),
});
const sheet = (name: string, rows: (string | number)[][]): SampleFile => ({
  name,
  mediaType: 'text/csv',
  content: csv(rows),
});
const plain = (name: string, text: string): SampleFile => ({
  name,
  mediaType: 'text/plain',
  content: Buffer.from(`${text}\n`),
});
const image = (name: string, ...color: [number, number, number]): SampleFile => ({
  name,
  mediaType: 'image/png',
  content: png(...color),
});

export const sampleFiles: SampleFile[] = [
  document('Lease agreement - Rotterdam warehouse.pdf', 'Twelve month lease starting 1 March.'),
  document('Insurance certificate 2026.pdf', 'Covers stock in transit up to 50,000 dollars.'),
  document('Supplier contract - Evergreen Farms.pdf', 'Weekly delivery with 14-day payment terms.'),
  document('Safety inspection report.pdf', 'Cold room passed. Replace the loading dock light.'),
  document('Returns policy.pdf', 'Customers can return an order within 14 days.'),
  sheet('January orders.csv', [
    ['order', 'customer', 'stems', 'total'],
    [1041, 'Harbor Hotel', 400, 168],
    [1042, 'Lakeside Cafe', 120, 54],
  ]),
  sheet('December orders.csv', [
    ['order', 'customer', 'stems', 'total'],
    [981, 'Harbor Hotel', 650, 273],
    [982, 'Corner Market', 200, 88],
  ]),
  sheet('Supplier price list.csv', [
    ['supplier', 'flower', 'price per stem'],
    ['Evergreen Farms', 'Red tulip', 0.42],
    ['Polder Growers', 'White tulip', 0.39],
  ]),
  sheet('Stock count - cold room.csv', [
    ['flower', 'stems'],
    ['Red tulip', 1200],
    ['White tulip', 860],
  ]),
  sheet('Customer contacts export.csv', [
    ['name', 'city'],
    ['Harbor Hotel', 'Rotterdam'],
    ['Lakeside Cafe', 'Utrecht'],
  ]),
  sheet('Marketing spend by channel.csv', [
    ['channel', 'spend'],
    ['Search ads', 1200],
    ['Newsletter', 150],
  ]),
  markdown('Meeting notes.md', '- Confirm the spring delivery dates\n- Review the new price list'),
  markdown('Team onboarding checklist.md', '1. Set up accounts\n2. Tour the warehouse\n3. Shadow an order'),
  markdown('Customer interview - Harbor Hotel.md', 'They want fixed weekly delivery slots.'),
  markdown('Newsletter draft - spring.md', 'Spring tulips are here. Order before Friday for weekend delivery.'),
  markdown('Pricing experiment results.md', 'Bundles sold 18% better than single bunches.'),
  plain('Delivery driver instructions.txt', 'Use the rear entrance. Keep boxes upright and cold.'),
  plain('Refund email template.txt', 'Hello, your refund is on its way and arrives within five days.'),
  image('Storefront photo.png', 214, 120, 90),
  image('Tulip field.png', 90, 170, 110),
  image('Product photo.png', 220, 90, 120),
  image('Shop banner.png', 90, 120, 210),
  markdown('Spring launch brief.md', 'Launch three new bouquets on 1 March.'),
];

const google = (type: string) => `application/vnd.google-apps.${type}`;
export type DriveFile = {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime: string;
  owner: string;
  text: string;
  bytes?: Buffer;
};
const drive = (
  id: string,
  name: string,
  mimeType: string,
  modifiedTime: string,
  text: string,
  options: { owner?: string; bytes?: Buffer } = {},
): DriveFile => ({
  id: `seed-drive-${id}`,
  name,
  mimeType,
  modifiedTime: `${modifiedTime}T09:00:00.000Z`,
  owner: options.owner ?? 'Dev User',
  text,
  ...(options.bytes ? { bytes: options.bytes } : {}),
});

export const driveFiles: DriveFile[] = [
  drive('folder', 'Spring campaign', google('folder'), '2026-12-23', ''),
  drive('q1-plan', 'Q1 plan', google('document'), '2026-12-22', 'Q1 plan\n\nOpen the Rotterdam warehouse in March.'),
  drive('budget', 'Budget 2027', google('spreadsheet'), '2026-12-21', 'month,budget\nJanuary,12000\nFebruary,13500'),
  drive('board', 'Board update - December', google('presentation'), '2026-12-20', 'Revenue is up 8% month on month.', {
    owner: 'Alex Admin',
  }),
  drive('brand', 'Brand guidelines.pdf', 'application/pdf', '2026-12-18', 'Use the tulip mark on every order slip.', {
    bytes: pdf('Brand guidelines\n\nUse the tulip mark on every order slip.'),
  }),
  drive('launch', 'Spring launch timeline', google('spreadsheet'), '2026-12-16', 'task,date\nPhotos,2027-02-01'),
  drive('contract', 'Supplier contract - Polder Growers', google('document'), '2026-12-14', 'Delivery twice a week.', {
    owner: 'Tom Manager',
  }),
  drive('rota', 'Holiday rota', google('spreadsheet'), '2026-12-12', 'name,days\nMia,24 to 27 December'),
  drive('hiring', 'Hiring plan', google('document'), '2026-12-09', 'Two warehouse leads and one account manager.'),
  drive('faq', 'Customer FAQ', google('document'), '2026-12-05', 'Orders ship within two working days.', {
    owner: 'Mia Member',
  }),
  drive('orders', 'Orders archive 2025.csv', 'text/csv', '2026-11-28', 'order,total\n412,95\n413,140', {
    bytes: Buffer.from('order,total\n412,95\n413,140\n'),
  }),
  drive('photo', 'Bouquet photo.png', 'image/png', '2026-11-20', '', { bytes: png(230, 150, 60) }),
  drive('pitch', 'Hotel partnership pitch', google('presentation'), '2026-11-14', 'Weekly flowers for hotel lobbies.'),
  drive('pricing', 'Wholesale pricing', google('spreadsheet'), '2026-11-02', 'flower,price\nRed tulip,0.42'),
];
