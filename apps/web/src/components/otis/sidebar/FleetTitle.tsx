export function FleetTitle({ title, detail }: { title: string; detail?: string | null }) {
  return (
    <span className="block min-w-0 truncate" title={detail ? title + "\n" + detail : title}>
      {title}
    </span>
  );
}
