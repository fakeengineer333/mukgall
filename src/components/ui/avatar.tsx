"use client";

import * as React from "react";
import { cn } from "@/lib/utils";
import Image from "next/image";
import { isAllowedStorageImageUrl } from "@/lib/urlSafety";

interface AvatarProps extends React.HTMLAttributes<HTMLDivElement> {
  src?: string | null;
  alt?: string;
  fallbackText?: string;
  size?: "sm" | "md" | "lg" | "xl";
}

const sizeClasses = {
  sm: "h-8 w-8 text-xs",
  md: "h-10 w-10 text-sm",
  lg: "h-14 w-14 text-base",
  xl: "h-20 w-20 text-xl font-bold",
};

function canOptimizeAvatarSrc(src: string | null | undefined): boolean {
  if (!src) return false;
  if (src.startsWith("/") || src.startsWith("blob:")) return true;
  return isAllowedStorageImageUrl(src, ["avatars", "chat-images", "gallery-images"]);
}

export function Avatar({
  src,
  alt = "User Avatar",
  fallbackText = "?",
  size = "md",
  className,
  ...props
}: AvatarProps) {
  const [failedSrc, setFailedSrc] = React.useState<string | null>(null);

  const initial = (fallbackText || "?").slice(0, 1).toUpperCase();
  const showImage =
    Boolean(src) && src !== failedSrc && canOptimizeAvatarSrc(src);

  return (
    <div
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-gradient-to-tr from-blue-600 to-indigo-600 font-semibold text-white select-none ring-2 ring-zinc-200/50 dark:ring-zinc-800/80 shadow-sm",
        sizeClasses[size],
        className
      )}
      {...props}
    >
      {showImage && src ? (
        <Image
          src={src}
          alt={alt}
          fill
          sizes="80px"
          className="object-cover"
          onError={() => setFailedSrc(src)}
        />
      ) : (
        <span>{initial}</span>
      )}
    </div>
  );
}
