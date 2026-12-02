export function addAppUtm(url: string): string {
  try {
    const parsedUrl = new URL(url);

    parsedUrl.searchParams.set("utm_source", "stead.chat");

    return parsedUrl.toString();
  } catch {
    return url; // Return original URL if parsing fails
  }
}
