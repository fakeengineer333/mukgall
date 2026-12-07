"use client";

import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { CornerDownRight, X } from "lucide-react";
import { LinkPreviewCard } from "@/components/common/LinkPreviewCard";
import { YouTubeEmbed } from "@/components/common/YouTubeEmbed";
import { extractYouTubeInfo, YouTubeInfo } from "@/lib/youtube";

interface FormattedTextProps {
  content: string;
  showPreview?: boolean;
  compactPreview?: boolean;
  bubbleStyle?: "default" | "me" | "other" | "post" | "comment";
  className?: string;
  maxLines?: number;
}

// Regex to capture full URLs (https?://...), internal post links (/posts/123), www...., and common web domains
const URL_REGEX =
  /(https?:\/\/[^\s<]+[^<.,:;"')\]\s]|\/posts\/\d+|(?:www\.)[^\s<]+[^<.,:;"')\]\s]|(?:[a-zA-Z0-9-]+\.)+(?:com|net|org|kr|co\.kr|io|dev|app|me|ai|tv|xyz|info)(?:\/[^\s<]*[^<.,:;"')\]\s])?)/gi;

function toValidHref(rawUrl: string): string {
  if (rawUrl.startsWith("/")) {
    return rawUrl;
  }
  if (/^https?:\/\//i.test(rawUrl)) {
    return rawUrl;
  }
  return `https://${rawUrl}`;
}

function parseQuoteReply(content: string): {
  quoteInfo: { author: string; text: string } | null;
  cleanContent: string;
} {
  const quoteMatch = content.match(/^>\s*\[답장:\s*([^\]]+)\]\s*([^\n]+)\n?([\s\S]*)$/);
  if (quoteMatch) {
    return {
      quoteInfo: {
        author: quoteMatch[1].trim(),
        text: quoteMatch[2].trim(),
      },
      cleanContent: quoteMatch[3].trim(),
    };
  }
  return { quoteInfo: null, cleanContent: content };
}

export function FormattedText({
  content,
  showPreview = true,
  compactPreview = false,
  bubbleStyle = "default",
  className = "",
  maxLines,
}: FormattedTextProps) {
  const textRef = useRef<HTMLParagraphElement>(null);
  const [isClamped, setIsClamped] = useState(false);
  const [isModalOpen, setIsModalOpen] = useState(false);
  // Check for quote reply pattern: "> [답장: {author}] {quoteText}\n{actualBody}"
  const { quoteInfo, cleanContent } = parseQuoteReply(content);

  // Extract unique URLs for previews
  const urls = useMemo(() => {
    const matches = cleanContent.match(URL_REGEX);
    if (!matches) return [];
    const normalizedList = matches.map((m) => toValidHref(m));
    return Array.from(new Set(normalizedList)).slice(0, 4);
  }, [cleanContent]);

  // Separate YouTube videos from standard web links
  const { youtubeItems, linkPreviewUrls } = useMemo(() => {
    const ytList: YouTubeInfo[] = [];
    const otherList: string[] = [];

    for (const u of urls) {
      const yt = extractYouTubeInfo(u);
      if (yt) {
        if (!ytList.some((item) => item.videoId === yt.videoId)) {
          ytList.push(yt);
        }
      } else {
        otherList.push(u);
      }
    }

    return {
      youtubeItems: ytList.slice(0, 2),
      linkPreviewUrls: otherList.slice(0, 2),
    };
  }, [urls]);

  // Tokenize text into plain text chunks and clickable URL links
  const renderedContent = useMemo(() => {
    const parts: React.ReactNode[] = [];
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    const regex = new RegExp(URL_REGEX);

    while ((match = regex.exec(cleanContent)) !== null) {
      const matchedText = match[0];
      const matchIndex = match.index;
      const validHref = toValidHref(matchedText);

      // Push preceding plain text
      if (matchIndex > lastIndex) {
        parts.push(cleanContent.substring(lastIndex, matchIndex));
      }

      // Link style based on container
      let linkClass = "underline underline-offset-2 [overflow-wrap:anywhere] transition-colors font-medium";
      if (bubbleStyle === "me") {
        linkClass += " text-blue-100 hover:text-white underline-offset-4";
      } else {
        linkClass += " text-blue-600 dark:text-blue-400 hover:text-blue-700 dark:hover:text-blue-300";
      }

      // Push clickable link (Next.js Link if internal)
      const isInternal = validHref.startsWith("/");
      parts.push(
        isInternal ? (
          <Link
            key={`link-${matchIndex}`}
            href={validHref}
            onClick={(e) => e.stopPropagation()}
            className={linkClass}
          >
            {matchedText}
          </Link>
        ) : (
          <a
            key={`link-${matchIndex}`}
            href={validHref}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            className={linkClass}
          >
            {matchedText}
          </a>
        )
      );

      lastIndex = regex.lastIndex;
    }

    // Push remaining plain text
    if (lastIndex < cleanContent.length) {
      parts.push(cleanContent.substring(lastIndex));
    }

    return parts;
  }, [cleanContent, bubbleStyle]);

  // Detect whether the text is cut by the line clamp
  useLayoutEffect(() => {
    const el = textRef.current;
    if (!maxLines || !el) return;
    setIsClamped(el.scrollHeight > el.clientHeight + 1);
  }, [maxLines, renderedContent]);

  // Close the modal with the Escape key
  useEffect(() => {
    if (!isModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setIsModalOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isModalOpen]);

  const cardVariant: "default" | "me" | "other" =
    bubbleStyle === "me" ? "me" : bubbleStyle === "other" ? "other" : "default";

  return (
    <div className={`min-w-0 max-w-full space-y-1.5 ${className}`}>
      {/* Quote Box if present */}
      {quoteInfo && (
        <div
          className={`mb-2 min-w-0 max-w-full overflow-clip p-2 rounded-lg border-l-4 text-xs select-none transition-colors ${
            bubbleStyle === "me"
              ? "border-l-blue-300 bg-blue-700/60 text-blue-100"
              : "border-l-blue-500 bg-zinc-100/90 dark:bg-zinc-800/80 text-zinc-700 dark:text-zinc-300"
          }`}
        >
          <div className="flex items-center gap-1 min-w-0 font-bold text-[11px] mb-0.5 opacity-90">
            <CornerDownRight className="h-3 w-3 shrink-0" />
            <span className="truncate">답장: {quoteInfo.author}</span>
          </div>
          <p className="truncate opacity-80 pl-4">{quoteInfo.text}</p>
        </div>
      )}

      {/* Clickable text with preserved whitespace and word-break */}
      <p
        ref={textRef}
        className="whitespace-pre-wrap [overflow-wrap:anywhere] leading-relaxed text-left"
        style={
          maxLines
            ? {
                display: "-webkit-box",
                WebkitBoxOrient: "vertical",
                WebkitLineClamp: maxLines,
                overflow: "hidden",
              }
            : undefined
        }
      >
        {renderedContent}
      </p>

      {maxLines && isClamped && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setIsModalOpen(true);
          }}
          className={`text-xs font-semibold underline underline-offset-2 ${
            bubbleStyle === "me"
              ? "text-blue-100 hover:text-white"
              : "text-blue-600 dark:text-blue-400 hover:text-blue-700 dark:hover:text-blue-300"
          }`}
        >
          더보기
        </button>
      )}

      {isModalOpen &&
        createPortal(
          <div
            className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-4"
            onClick={() => setIsModalOpen(false)}
          >
            <div
              role="dialog"
              aria-modal="true"
              className="relative flex max-h-[80vh] w-full max-w-lg flex-col rounded-2xl bg-white p-5 text-sm text-zinc-900 shadow-xl dark:bg-zinc-900 dark:text-zinc-100"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                aria-label="닫기"
                onClick={() => setIsModalOpen(false)}
                className="absolute right-3 top-3 rounded-full p-1 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <X className="h-4 w-4" />
              </button>
              <div className="mt-4 min-h-0 overflow-y-auto pr-1">
                <p className="whitespace-pre-wrap [overflow-wrap:anywhere] leading-relaxed text-left">
                  {renderedContent}
                </p>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* Embedded YouTube Video Players */}
      {showPreview && youtubeItems.length > 0 && (
        <div className="space-y-3 pt-1.5 w-full">
          {youtubeItems.map((yt) => (
            <YouTubeEmbed
              key={yt.videoId}
              videoId={yt.videoId}
              startTime={yt.startTime}
              originalUrl={yt.originalUrl}
            />
          ))}
        </div>
      )}

      {/* OpenGraph Rich Preview Cards */}
      {showPreview && linkPreviewUrls.length > 0 && (
        <div className="space-y-2 pt-1 w-full overflow-hidden">
          {linkPreviewUrls.map((targetUrl) => (
            <LinkPreviewCard
              key={targetUrl}
              url={targetUrl}
              variant={cardVariant}
              compact={compactPreview}
            />
          ))}
        </div>
      )}
    </div>
  );
}

