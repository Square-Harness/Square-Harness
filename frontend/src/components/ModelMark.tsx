// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

/** The Square Harness logo: an ink square with a small square in its corner. */
export function BrandMark({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 28 28" aria-hidden="true" className="brand-mark">
      <rect width="28" height="28" rx="6" className="brand-cover" />
      <rect x="13" y="13" width="9" height="9" rx="1" className="brand-square" />
    </svg>
  )
}

/** The model's mark beside its messages in a conversation: the logo, never a skill's symbol. `title` names what wrote
 * the message when it is not the plain assistant (an investigation's report, a literature check's answer). */
export function ModelMark({ title }: { title?: string }) {
  return <span className="in-margin speaker model-mark" title={title || 'Square Harness'}><BrandMark size={22} /></span>
}
