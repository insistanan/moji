export function webUrl(value: string) {
  const url = URL.parse(value);
  if (url && (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) return url;
}

export function serviceUrl(value: string) {
  const url = webUrl(value);
  if (url && !url.search && !url.hash) return url;
}
