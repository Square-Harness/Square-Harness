// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { lazy, Suspense } from 'react'
import { CodeEditor, type EditorProps } from '../components/CodeEditor'

const CodeMirrorEditor = lazy(() => import('./CodeMirrorEditor'))

/** While the two editors are compared: `localStorage['square-editor'] = 'codemirror'` opens files in the new one. */
function useCodeMirror() {
  try { return localStorage.getItem('square-editor') === 'codemirror' } catch { return false }
}

/** The editor of a text file; `file` tells one file from another of the same name. */
export function FileEditor({ file, ...props }: EditorProps & { file: string }) {
  return useCodeMirror() ? <Suspense fallback={null}><CodeMirrorEditor key={file} {...props} /></Suspense> : <CodeEditor {...props} />
}
