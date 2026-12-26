import { resolveResource } from "@tauri-apps/api/path";
import { readTextFile } from "@tauri-apps/plugin-fs";

/** The list scripts/licences.mjs writes into the installer. */
export type LicenceEntry = {
  name: string;
  version?: string;
  licence?: string;
  source?: string;
  note?: string;
  texts: { title: string; file: string }[];
};

async function readResource(file: string): Promise<string> {
  const path = await resolveResource(`resources/licences/${file}`);
  return readTextFile(path.replace(/^\\\\\?\\/, ""));
}

export async function licenceList(): Promise<LicenceEntry[]> {
  return (JSON.parse(await readResource("index.json")) as { components: LicenceEntry[] })
    .components;
}

export async function licenceText(entry: LicenceEntry): Promise<string> {
  const texts = await Promise.all(
    entry.texts.map(async (t) => `${t.title}\n\n${await readResource(t.file)}`),
  );
  return texts.join("\n\n----------\n\n");
}
