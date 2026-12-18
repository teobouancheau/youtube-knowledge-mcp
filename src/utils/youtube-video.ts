import { formatYouTubeDate } from './format.js';
import { TIMEOUTS, parseYtDlpJson, runYtDlp } from './ytdlp.js';
import { commentsRowSchema } from './youtube-schemas.js';
import { extractVideoId, formatDuration, watchUrl } from './youtube-url.js';
import { toThreads, type ThreadedComments } from './comment-threads.js';
import { readVideoStats } from './video-stats-cache.js';

/** Everything read about one video: metadata, chapters and comments. */

export interface VideoInfo {
  id: string;
  title: string;
  channel: string;
  duration: number;
  durationFormatted: string;
  uploadDate: string;
  description: string;
  tags: string[];
  url: string;
  thumbnailUrl: string;
  viewCount: number;
  likeCount: number;
  commentCount: number;
}

export interface Chapter {
  title: string;
  startTime: number;
  startTimeFormatted: string;
  endTime: number;
  endTimeFormatted: string;
}

export interface VideoComment {
  author: string;
  text: string;
  likeCount: number;
  isPinned: boolean;
}

export async function getVideoInfo(urlOrId: string): Promise<VideoInfo> {
  const videoId = extractVideoId(urlOrId);
  // The same cached full read that serves details, chapters and captions.
  const { stats } = await readVideoStats(urlOrId, { tolerateRefusal: true });

  return {
    id: stats.id === '' ? videoId : stats.id,
    title: stats.title === 'Unknown' ? '' : stats.title,
    channel: stats.channel === 'Unknown' ? '' : stats.channel,
    duration: stats.durationSeconds,
    durationFormatted: formatDuration(Math.floor(stats.durationSeconds)),
    uploadDate: stats.uploadDate === '' ? '' : formatYouTubeDate(stats.uploadDate),
    description: stats.description,
    tags: stats.tags,
    url: watchUrl(videoId),
    thumbnailUrl: stats.thumbnailUrl ?? '',
    viewCount: stats.viewCount ?? 0,
    likeCount: stats.likeCount ?? 0,
    commentCount: stats.commentCount ?? 0,
  };
}

export async function getChapters(urlOrId: string): Promise<Chapter[]> {
  return (await getVideoDetails(urlOrId)).chapters;
}

/**
 * Publication date, length and chapters, from a single metadata fetch.
 *
 * Reading a channel needs all three per video, and asking for them separately
 * spawns yt-dlp twice for one identical `-j` request — doubling the requests a
 * build makes to YouTube, which is the thing most likely to get it throttled.
 * `getChapters` is the same call with everything but the chapters discarded.
 */
export interface VideoDetails {
  uploadDate: string;
  durationSeconds: number;
  chapters: Chapter[];
  /** YouTube's own count, from a read without --write-comments. Approximate and lagging. */
  commentCount?: number;
}

export async function getVideoDetails(urlOrId: string): Promise<VideoDetails> {
  // A projection of the one full read, not a second spawn. This used to run
  // its own `-j` and discard everything but three fields, so a caller wanting
  // a title and a chapter list paid for two extractions of the same video.
  const { stats } = await readVideoStats(urlOrId);

  return {
    uploadDate: stats.uploadDate,
    durationSeconds: stats.durationSeconds,
    chapters: stats.chapters.map((chapter) => ({
      title: chapter.title,
      startTime: chapter.startTime,
      startTimeFormatted: formatDuration(Math.floor(chapter.startTime)),
      endTime: chapter.endTime,
      endTimeFormatted: formatDuration(Math.floor(chapter.endTime)),
    })),
    ...(stats.commentCount === undefined ? {} : { commentCount: stats.commentCount }),
  };
}

export interface CommentsResult extends ThreadedComments {
  /**
   * Whether yt-dlp's own iteration finished rather than being cut off.
   *
   * From common.py:3882-3908: `comment_count` is overwritten with the number
   * extracted, and set to null when the walk was interrupted. Necessary for
   * completeness but NOT sufficient — `itertools.islice` also ends iteration
   * at a cap, so a capped run reports that it finished too.
   */
  ranToExhaustion: boolean;
  /** True when the video has comments turned off, where zero is the real total. */
  commentsDisabled: boolean;
  extractedTotal: number;
}

export async function getComments(
  urlOrId: string,
  options: {
    limit?: number;
    sort?: 'top' | 'new';
    maxRepliesPerThread?: number;
    /** Retry transient failures. Off for long harvests that must not double the wait. */
    retry?: boolean;
  } = {}
): Promise<CommentsResult> {
  const limit = options.limit ?? 20;
  const sort = options.sort ?? 'top';
  const videoId = extractVideoId(urlOrId);
  const url = watchUrl(videoId);

  const stdout = await runYtDlp(
    [
      '-j',
      '--skip-download',
      '--write-comments',
      '--extractor-args',
      // Five positions, per _video.py:2578: total, parents, replies, per
      // thread, depth. An omitted position means unbounded, not a default, so
      // every one is stated. Depth is 2 because YouTube's tree is two levels
      // and a deeper cap would spend requests on nothing.
      youtubeCommentArgs({ limit, sort, maxRepliesPerThread: options.maxRepliesPerThread ?? 100 }),
    ],
    {
      label: 'get_comments',
      timeoutMs: commentsTimeoutMs(limit),
      retry: options.retry ?? true,
      target: url,
    }
  );

  const data = parseYtDlpJson(stdout, commentsRowSchema, 'video comments');
  const rows = data.comments ?? [];

  return {
    ...toThreads(rows),
    ranToExhaustion: data.comment_count !== null && data.comment_count !== undefined,
    commentsDisabled:
      (data.comments === null || data.comments === undefined) &&
      (data.comment_count === null || data.comment_count === undefined),
    extractedTotal: rows.length,
  };
}

const COMMENTS_PER_BUDGET_UNIT = 1_000;
const COMMENT_BUDGET_UNIT_MS = 60_000;

/** The time budget for a comment read scales with the cap that was asked for. */
export function commentsTimeoutMs(limit: number): number {
  return (
    TIMEOUTS.comments +
    Math.ceil(Math.max(0, limit) / COMMENTS_PER_BUDGET_UNIT) * COMMENT_BUDGET_UNIT_MS
  );
}

function youtubeCommentArgs(options: {
  limit: number;
  sort: 'top' | 'new';
  maxRepliesPerThread: number;
}): string {
  const parents = Math.max(1, Math.ceil(options.limit / 2));
  const replies = Math.max(0, options.limit - parents);
  return [
    `youtube:comment_sort=${options.sort}`,
    `max_comments=${String(options.limit)},${String(parents)},${String(replies)},${String(options.maxRepliesPerThread)},2`,
  ].join(';');
}
