/** ダウンロードのファイル名のヘッダー。ヘッダーに日本語は直接書けないので、ASCII の代替名と、エンコードした本当の名前（RFC 5987）を並べる */
export function contentDisposition(type: "attachment" | "inline", file: string): string {
  const ascii = file.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(file).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
