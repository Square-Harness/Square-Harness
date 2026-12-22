// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { Component, type ReactNode } from 'react'

type Props = { text: string; inline?: boolean; hidden?: boolean; children: ReactNode }

/** A text that cannot be typeset is shown as it was written, and the rest of the page stays. It is tried again when it
 * changes (an answer still arriving). `hidden`: a text prepared ahead (Warmup), which draws nothing. */
export class AsWritten extends Component<Props, { failed: boolean; text: string }> {
  state = { failed: false, text: this.props.text }
  static getDerivedStateFromError() { return { failed: true } }
  static getDerivedStateFromProps(props: Props, state: { text: string }) {
    return props.text === state.text ? null : { failed: false, text: props.text }
  }
  render() {
    const { text, inline, hidden, children } = this.props
    if (!this.state.failed) return children
    if (hidden) return null
    return inline ? <span className="prose-inline">{text}</span> : <div className="prose"><p className="as-written">{text}</p></div>
  }
}
