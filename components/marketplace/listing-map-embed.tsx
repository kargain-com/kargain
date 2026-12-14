import { buildOsmEmbedUrl } from "@/lib/geo/osm-embed-url";

type Props = {
  lat: number;
  lng: number;
  title: string;
};

/** OpenStreetMap embed (no extra deps). Bounding box ~ neighborhood scale. */
export function ListingMapEmbed({ lat, lng, title }: Props) {
  const src = buildOsmEmbedUrl(lat, lng);

  return (
    <iframe
      title={title}
      src={src}
      className="h-64 w-full rounded-md border border-border-default bg-bg-surface"
      loading="lazy"
      referrerPolicy="no-referrer-when-downgrade"
    />
  );
}
