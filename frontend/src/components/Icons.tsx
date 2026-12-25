// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// A small stroke icon set; everything else in the interface is typographic.
import type { ReactNode } from 'react'

type IconProps = { size?: number | string; title?: string }

function Icon({ size = 18, title, children }: IconProps & { children: ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden={title ? undefined : true} role={title ? 'img' : undefined}>
      {title && <title>{title}</title>}
      {children}
    </svg>
  )
}

/** One mathematical question branching into two lines of inquiry. */
export const InvestigationIcon = (p: IconProps) => <Icon {...p}>
  <path d="M8 12h4V5.5h4m-4 6.5v6.5h4" />
  <rect x="2.5" y="9.5" width="5" height="5" fill="currentColor" />
  <rect x="16" y="3" width="5" height="5" /><rect x="16" y="16" width="5" height="5" />
</Icon>
export const ShareIcon = (p: IconProps) => <Icon {...p}>
  <path d="M12 15V3m-4 4 4-4 4 4M7 10H5v11h14V10h-2" />
</Icon>
export const NotebookIcon = (p: IconProps) => <Icon {...p}>
  <rect x="4" y="3" width="16" height="18" rx="1.5" /><path d="M8 3v18m3.5-13h5m-5 3.5h4" />
</Icon>
export const MenuIcon = (p: IconProps) => <Icon {...p}><path d="M4 7h16M4 12h16M4 17h16" /></Icon>
export const PlusIcon = (p: IconProps) => <Icon {...p}><path d="M12 5v14M5 12h14" /></Icon>
export const MinusIcon = (p: IconProps) => <Icon {...p}><path d="M5 12h14" /></Icon>
/** A branch of a Git repository. */
export const BranchIcon = (p: IconProps) => <Icon {...p}><circle cx="7" cy="5.5" r="2.2" /><circle cx="7" cy="18.5" r="2.2" /><circle cx="17" cy="8.5" r="2.2" /><path d="M7 8v8M17 11c0 4-10 2-10 5" /></Icon>
export const PauseIcon = (p: IconProps) => <Icon {...p}><path d="M9 6v12M15 6v12" /></Icon>
// A filled square, the notebook's end-of-proof mark: stop for good.
export const StopIcon = (p: IconProps) => <Icon {...p}><rect x="6.5" y="6.5" width="11" height="11" rx="1" fill="currentColor" /></Icon>
export const PlayIcon = (p: IconProps) => <Icon {...p}><path d="M8 5.5v13l10-6.5z" /></Icon>
export const CloseIcon = (p: IconProps) => <Icon {...p}><path d="M6 6l12 12M18 6L6 18" /></Icon>
export const TrashIcon = (p: IconProps) => <Icon {...p}><path d="M4 7h16M9 7V4h6v3M7 7l1 14h8l1-14M10 11v6M14 11v6" /></Icon>
export const ChevronIcon = (p: IconProps) => <Icon {...p}><path d="M9 6l6 6-6 6" /></Icon>
/** The Enter key (↵): sends the message. */
export const EnterIcon = (p: IconProps) => <Icon {...p}><path d="M19 6v6a2 2 0 0 1-2 2H6" /><path d="M10 10l-4 4 4 4" /></Icon>
export const FileIcon = (p: IconProps) => <Icon {...p}><path d="M7 3h7l4 4v14H7z" /><path d="M14 3v4h4" /></Icon>
export const PaperclipIcon = (p: IconProps) => <Icon {...p}>
  <path d="m20 11-8.5 8.5a5.3 5.3 0 0 1-7.5-7.5l9-9a3.5 3.5 0 0 1 5 5l-9 9a1.77 1.77 0 0 1-2.5-2.5L15 6" />
</Icon>
export const PinIcon = (p: IconProps) => <Icon {...p}><path d="M9 4h6l-1 6 3 3H7l3-3z" /><path d="M12 13v7" /></Icon>
export const CheckIcon = (p: IconProps) => <Icon {...p}><path d="M5 12.5l4.5 4.5L19 7" /></Icon>
/** Two overlapping sheets: copy to the clipboard. */
export const CopyIcon = (p: IconProps) => <Icon {...p}><rect x="8" y="8" width="12" height="12" rx="1.5" /><path d="M16 8V5.5A1.5 1.5 0 0 0 14.5 4h-9A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H8" /></Icon>
export const PhoneIcon = (p: IconProps) => <Icon {...p}><rect x="7" y="2.5" width="10" height="19" rx="2" /><path d="M11 18.5h2" /></Icon>
// An Erlenmeyer flask with a liquid line and a bubble: the Python Lab's mark.
export const FlaskIcon = (p: IconProps) => <Icon {...p}><path d="M8.5 3h7" /><path d="M10 3v6.2L4.6 18.4A1.7 1.7 0 0 0 6.1 21h11.8a1.7 1.7 0 0 0 1.5-2.6L14 9.2V3" /><path d="M7.3 14.5h9.4" /><circle cx="11.2" cy="17.7" r="0.9" /></Icon>
// A magnifying glass: the Literature notebook's cover.
export const SearchIcon = (p: IconProps) => <Icon {...p}><circle cx="10.5" cy="10.5" r="6" /><path d="M15 15l5.5 5.5" /></Icon>
export const BackIcon = (p: IconProps) => <Icon {...p}><path d="M15 6l-6 6 6 6" /></Icon>
/** A box with an arrow leaving it: opens in a new tab. */
export const DownloadIcon = (p: IconProps) => <Icon {...p}><path d="M12 4v11M7 10l5 5 5-5M5 19h14" /></Icon>
/** An envelope: a message to send. */
export const MailIcon = (p: IconProps) => <Icon {...p}><rect x="3.5" y="5.5" width="17" height="13" rx="1.5" /><path d="M4 7l8 6 8-6" /></Icon>
export const LockIcon = (p: IconProps) => <Icon {...p}><rect x="5" y="11" width="14" height="9.5" rx="1.5" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></Icon>
export const ExternalIcon = (p: IconProps) => <Icon {...p}><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" /></Icon>
// A panel with its edge: the side a panel slides to (left list, right overview).
export const PanelLeftIcon = (p: IconProps) => <Icon {...p}><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="M9.5 4.5v15" /><path d="M16 10l-2 2 2 2" /></Icon>
/** A table of contents, its second level indented: a PDF's outline. */
export const OutlineIcon = (p: IconProps) => <Icon {...p}><path d="M4 6h1M8 6h12M7.5 12h1M11.5 12h8.5M7.5 18h1M11.5 18h8.5" /></Icon>
export const PanelRightIcon = (p: IconProps) => <Icon {...p}><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="M14.5 4.5v15" /><path d="M8 10l2 2-2 2" /></Icon>
/** Two arrows pointing outwards, to the top right and the bottom left: expand a panel. */
export const ExpandIcon = (p: IconProps) => <Icon {...p}><path d="M14 4h6v6M20 4l-6 6M10 20H4v-6M4 20l6-6" /></Icon>
/** A frame in two halves: two files side by side. */
export const SideBySideIcon = (p: IconProps) => <Icon {...p}><path d="M3 5h18v14H3zM12 5v14" /></Icon>
/** The same arrows pointing inwards: bring an expanded panel back to its size. */
export const RestoreIcon = (p: IconProps) => <Icon {...p}><path d="M20 4l-6 6M14 5v5h5M4 20l6-6M10 19v-5H5" /></Icon>
/** A ring binder, spine and rings at the left: a project, as distinct from the workspace folder. */
export const ProjectIcon = (p: IconProps) => <Icon {...p}><rect x="4" y="3.5" width="16" height="17" rx="2" /><path d="M8.5 3.5v17" /><path d="M12 8.5h4.5M12 12h4.5" /></Icon>
export const FolderIcon = (p: IconProps) => <Icon {...p}><path d="M3.5 7.5v10.5a1.5 1.5 0 0 0 1.5 1.5h14a1.5 1.5 0 0 0 1.5-1.5V9.5A1.5 1.5 0 0 0 19 8h-7L10 5.5H5A1.5 1.5 0 0 0 3.5 7z" /></Icon>
// Three squares: more actions, in the notebook's own marks.
export const MoreIcon = (p: IconProps) => <Icon {...p}><rect x="4.4" y="10.9" width="2.2" height="2.2" rx="0.4" fill="currentColor" /><rect x="10.9" y="10.9" width="2.2" height="2.2" rx="0.4" fill="currentColor" /><rect x="17.4" y="10.9" width="2.2" height="2.2" rx="0.4" fill="currentColor" /></Icon>
/** An arrow turning back: undo, revert. */
export const UndoIcon = (p: IconProps) => <Icon {...p}><path d="M9 14L4 9l5-5" /><path d="M4 9h10a6 6 0 0 1 0 12h-3" /></Icon>
// A brush with a full, filled tuft: the TikZ skill draws a figure.
export const BrushIcon = (p: IconProps) => <Icon {...p}><path d="M11.9 9.9 19.6 3.1a.95.95 0 0 1 1.3 1.3L14.1 12.1" /><path d="M13.2 8.7 15.3 10.8" /><path d="M11.9 9.9C7.6 9.6 4.9 12.1 4.6 15.4 4.4 17.6 3.9 19.4 2.8 21.2c3.1.3 6.2-.6 8.6-2.8 2.4-2.2 3.4-4.2 2.7-6.3z" fill="currentColor" /></Icon>
export const PencilIcon = (p: IconProps) => <Icon {...p}><path d="M4 20l1-4.5L16.5 4a1.8 1.8 0 0 1 2.5 0l1 1a1.8 1.8 0 0 1 0 2.5L8.5 19z" /><path d="M14.5 6l3.5 3.5" /></Icon>
// Sliders with square stops, like the effort scale.
export const SlidersIcon = (p: IconProps) => <Icon {...p}><path d="M4 7h7M16 7h4M4 17h3M12 17h8" /><rect x="11" y="4.5" width="5" height="5" rx="1" /><rect x="7" y="14.5" width="5" height="5" rx="1" /></Icon>
// Stacked sheets: several pieces of work at once.
export const StackIcon = (p: IconProps) => <Icon {...p}><rect x="4" y="9" width="12" height="11" rx="1.5" /><path d="M8 9V5.5A1.5 1.5 0 0 1 9.5 4h9A1.5 1.5 0 0 1 20 5.5v8a1.5 1.5 0 0 1-1.5 1.5H16" /></Icon>
export const InfoIcon = (p: IconProps) => <Icon {...p}><rect x="4" y="4" width="16" height="16" rx="2.5" /><path d="M12 11v5.5M12 7.6v.4" /></Icon>
export const NotesIcon = (p: IconProps) => <Icon {...p}><rect x="5" y="3.5" width="14" height="17" rx="2" /><path d="M9 8.5h6M9 12h6M9 15.5h3.5" /></Icon>
export const CommentIcon = (p: IconProps) => <Icon {...p}><path d="M4.5 5.5h15a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H12l-4.5 3.5v-3.5h-3a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1z" /></Icon>
/** A speech bubble with a plus: add to the message being written (Reply). */
export const CommentAddIcon = (p: IconProps) => <Icon {...p}><path d="M12 5.5H4.5a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h3V20l4.5-3.5h7.5a1 1 0 0 0 1-1V12" /><path d="M18 3v6m-3-3h6" /></Icon>
/** An arrow turning back: reply to a passage. */
export const ReplyIcon = (p: IconProps) => <Icon {...p}><path d="M9.5 7 4.5 12l5 5" /><path d="M4.5 12h9a6 6 0 0 1 6 6v1" /></Icon>
// A lightbulb: the Explain skill's mark.
/** Proof Check: the end-of-proof square, ticked. */
export const ProofCheckIcon = (p: IconProps) => <Icon {...p}><rect x="4" y="4" width="16" height="16" rx="1.5" /><path d="M8 12.5l3 3 5.2-6.5" /></Icon>
/** Typo: a letter with the proofreader's wavy underline. */
export const TypoIcon = (p: IconProps) => <Icon {...p}><path d="M6.5 15L11.5 3.5h1L17.5 15M8.6 11h6.8" /><path d="M4 20c1.3-1.6 2.7-1.6 4 0s2.7 1.6 4 0 2.7-1.6 4 0 2.7 1.6 4 0" /></Icon>
export const BulbIcon = (p: IconProps) => <Icon {...p}><path d="M9.2 17.5h5.6M10.2 20.5h3.6" /><path d="M12 3.5a6 6 0 0 0-3.9 10.6c.7.6 1.1 1.4 1.1 2.4v1h5.6v-1c0-1 .4-1.8 1.1-2.4A6 6 0 0 0 12 3.5z" /></Icon>
