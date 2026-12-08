type AntigravityLogoProps = {
  className?: string;
};

/** Used by `LLMProviderLogo` to represent Antigravity CLI sessions and settings. */
export default function AntigravityLogo({ className = 'w-5 h-5' }: AntigravityLogoProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      role="img"
      aria-label="Antigravity"
      className={className}
    >
      <path
        d="M12 3L4.5 19.5H8.5L12 11.4L15.5 19.5H19.5L12 3Z"
        fill="currentColor"
      />
      <circle cx="12" cy="17.2" r="2" fill="currentColor" />
    </svg>
  );
}
