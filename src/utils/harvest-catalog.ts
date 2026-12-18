import type { DatabaseSync } from 'node:sqlite';
import { runYtDlpLines } from './ytdlp-stream.js';
import {
  FLAT_PRINT_TEMPLATE,
  flatEntrySchema,
  toVideoListItem,
  type FlatEntry,
} from './flat-listing.js';
import { parseYtDlpJsonLines } from './ytdlp-parse.js';
import { resolveListTarget } from './youtube-url.js';
import { getChannelInfo } from './youtube-channel.js';
import { coverageOf } from './coverage.js';
import { saveReceipt } from './harvest-receipts.js';
import { inTransaction } from './store.js';
import { inBatches } from './batches.js';
import { concurrencyState } from './ytdlp-limiter.js';
import { throwIfAborted, reportProgress } from './context.js';
import { countRows } from './store-rows.js';
import { withChannelHarvestLock } from './harvest-lock.js';
import { YouTubeError } from './errors.js';
import type { Coverage } from '../harvest-schemas.js';

/**
 * Reading a channel's whole catalogue.
 *
 * The listing plane is cheap and is not bot-checked: measured 1,716 videos in
 * 31 seconds from one spawn, so a catalogue costs about a minute per channel
 * and the old 100-video cap was self-imposed rather than forced.
 *
 * Every tab is walked because a channel's videos are not all under /videos —
 * shorts, streams, releases and podcasts each have their own. The first tab
 * that lists a video owns it; later tabs record themselves in `also_in_tabs`.
 * Last-writer-wins would mislabel most of a music channel's catalogue.
 */

export const HARVEST_TABS = ['videos', 'shorts', 'streams', 'releases', 'podcasts'] as const;
export type HarvestTab = (typeof HARVEST_TABS)[number];

export const MAX_VIDEOS_PER_CATALOG = 10_000;

/**
 * Whether a listing failed only because the channel has no such tab.
 *
 * Recognised by the error's code, which the classifier assigns from yt-dlp's own words.
 * It used to look for those words in the message, which never carries them, so no
 * channel lacking a tab was ever catalogued as complete.
 */
export function isAbsentTab(error: unknown): boolean {
  return error instanceof YouTubeError && error.code === 'NOT_FOUND';
}

function errorMessage(error: unknown): string {
  if (error instanceof YouTubeError) return error.message;
  if (error instanceof Error) return error.message;
  return 'Unknown error';
}

export interface TabResult {
  tab: HarvestTab;
  listed: number;
  added: number;
  complete: boolean;
  error?: string;
}

export interface CatalogResult {
  channelId: string;
  name: string;
  handle: string;
  tabs: TabResult[];
  videosSeen: number;
  videosAdded: number;
  coverage: Coverage;
}

const UPSERT_VIDEO = `
INSERT INTO video (
  video_id, channel_id, title, duration_s, upload_date, view_count,
  live_status, thumbnail_url, tab, also_in_tabs, catalog_rank, listed_at
) VALUES (?,?,?,?,?,?,?,?,?,'[]',?,?)
ON CONFLICT(video_id) DO UPDATE SET
  title = excluded.title,
  duration_s = excluded.duration_s,
  view_count = excluded.view_count,
  live_status = excluded.live_status,
  thumbnail_url = excluded.thumbnail_url,
  listed_at = excluded.listed_at,
  -- The owning tab is kept; a later tab only records that it also lists this
  -- video, so a re-walk in a different order cannot relabel the catalogue.
  also_in_tabs = CASE
    WHEN video.tab = excluded.tab THEN video.also_in_tabs
    WHEN instr(video.also_in_tabs, excluded.tab) > 0 THEN video.also_in_tabs
    ELSE json_insert(video.also_in_tabs, '$[#]', excluded.tab)
  END`;

/** A channel tab as yt-dlp's flat listing, streamed one JSON line at a time. */
export async function streamTab(
  channelUrl: string,
  tab: HarvestTab,
  limit: number,
  onEntry: (entry: FlatEntry) => void,
  label = `harvest_channel:${tab}`
): Promise<{ completed: boolean; lines: number; error?: YouTubeError }> {
  const args = [
    '--skip-download',
    '--flat-playlist',
    '--lazy-playlist',
    '--print',
    FLAT_PRINT_TEMPLATE,
    '--playlist-end',
    String(limit),
  ];

  return runYtDlpLines(args, {
    label,
    target: resolveListTarget(`${channelUrl}/${tab}`),
    onLine: (line) => {
      for (const entry of parseYtDlpJsonLines(line, flatEntrySchema)) onEntry(entry);
    },
  });
}

/** The same listing as one string, for callers that need the whole stdout. */
export async function listTab(
  channelUrl: string,
  tab: HarvestTab,
  limit: number,
  label = `harvest_channel:${tab}`
): Promise<string> {
  const lines: string[] = [];
  const result = await streamTab(
    channelUrl,
    tab,
    limit,
    (entry) => lines.push(JSON.stringify(entry)),
    label
  );
  if (!result.completed) {
    throw (
      result.error ??
      new YouTubeError('YTDLP_FAILED', `Could not list the ${tab} tab of this channel.`)
    );
  }
  return lines.join('\n');
}

/**
 * Walks every tab of a channel into the store.
 *
 * A tab the channel simply does not have is not a failure — yt-dlp says so in
 * words, and treating that as an error would make every channel without a
 * podcasts tab look broken.
 */
export async function harvestCatalog(
  database: DatabaseSync,
  channel: string,
  options: { maxVideos?: number } = {}
): Promise<CatalogResult> {
  const maxVideos = Math.min(options.maxVideos ?? 500, MAX_VIDEOS_PER_CATALOG);

  // Resolving the channel comes before the lock because the lock is keyed on
  // the channel id, and only YouTube can turn a handle into one.
  const info = await getChannelInfo(channel);

  return withChannelHarvestLock(info.channelId, () => walkTabs(database, info, maxVideos));
}

async function walkTabs(
  database: DatabaseSync,
  info: Awaited<ReturnType<typeof getChannelInfo>>,
  maxVideos: number
): Promise<CatalogResult> {
  const now = Date.now();

  database
    .prepare(
      `INSERT INTO channel (channel_id, handle, name, channel_url, subscriber_count, description, first_seen_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(channel_id) DO UPDATE SET
         handle = excluded.handle, name = excluded.name, channel_url = excluded.channel_url,
         subscriber_count = excluded.subscriber_count, description = excluded.description,
         updated_at = excluded.updated_at`
    )
    .run(
      info.channelId,
      info.handle,
      info.name,
      info.channelUrl,
      info.subscriberCount,
      info.description,
      now,
      now
    );

  const tabs: TabResult[] = [];
  const seen = new Set<string>();
  let rank = 0;

  // Counted from the store, not from `seen`: on a second run every video is
  // new to the walk and none is new to the catalogue, and reporting the former
  // as "added" would make a re-run look like a fresh harvest.
  const countVideos = (): number =>
    countRows(database.prepare('SELECT COUNT(*) FROM video WHERE channel_id = ?'), info.channelId);
  const before = countVideos();

  interface TabWalk {
    tab: HarvestTab;
    entries: ReturnType<typeof toVideoListItem>[];
    completed: boolean;
    error?: unknown;
  }

  const walks = await inBatches<HarvestTab, TabWalk>(
    [...HARVEST_TABS],
    concurrencyState().limit,
    async (tab): Promise<TabWalk> => {
      throwIfAborted();
      const entries: FlatEntry[] = [];
      try {
        const result = await streamTab(info.channelUrl, tab, maxVideos, (entry) =>
          entries.push(entry)
        );
        return {
          tab,
          entries: entries.map(toVideoListItem),
          completed: result.completed,
          ...(result.completed ? {} : { error: result.error }),
        };
      } catch (error) {
        return { tab, entries: [], completed: false, error };
      }
    }
  );

  for (const walk of walks) {
    const { tab, entries } = walk;
    reportProgress(tabs.length, HARVEST_TABS.length, `harvest_channel: ${tab}`);

    if (entries.length === 0 && walk.error !== undefined) {
      const message = errorMessage(walk.error);
      const absent = isAbsentTab(walk.error);
      tabs.push({
        tab,
        listed: 0,
        added: 0,
        // A tab the channel does not have is a complete answer, not a gap.
        complete: absent,
        ...(absent ? {} : { error: message }),
      });
      continue;
    }

    const insert = database.prepare(UPSERT_VIDEO);
    const tabBefore = countVideos();

    inTransaction(database, () => {
      for (const entry of entries) {
        if (seen.size >= maxVideos) break;
        seen.add(entry.id);
        insert.run(
          entry.id,
          info.channelId,
          entry.title,
          entry.duration,
          entry.uploadDate === '' ? null : entry.uploadDate,
          entry.viewCount ?? null,
          entry.liveStatus ?? null,
          entry.thumbnailUrl ?? null,
          tab,
          rank,
          now
        );
        rank += 1;
      }
    });

    const message = walk.error === undefined ? undefined : errorMessage(walk.error);
    tabs.push({
      tab,
      listed: entries.length,
      added: countVideos() - tabBefore,
      complete: walk.completed && entries.length < maxVideos,
      ...(message === undefined ? {} : { error: message }),
    });
  }

  const everyTabComplete = tabs.every((tab) => tab.complete);
  const coverage = coverageOf({
    scope: 'channel-catalog',
    targetId: info.channelId,
    have: seen.size,
    source: `yt-dlp --flat-playlist over ${HARVEST_TABS.join(', ')}`,
    // Only an unbroken walk of every tab proves the catalogue is whole. A tab
    // that errored, or one that filled to the cap, leaves it unprovable.
    ...(everyTabComplete
      ? {
          expected: { value: seen.size, source: 'source-exhausted' as const },
          ranToExhaustion: true,
        }
      : {}),
    ...(seen.size >= maxVideos ? { limitApplied: maxVideos } : {}),
    ...(everyTabComplete ? {} : { resumeToken: `catalog:${info.channelId}` }),
  });

  inTransaction(database, () => {
    saveReceipt(database, coverage, { startedAt: now });
  });

  return {
    channelId: info.channelId,
    name: info.name,
    handle: info.handle,
    tabs,
    videosSeen: seen.size,
    videosAdded: countVideos() - before,
    coverage,
  };
}
