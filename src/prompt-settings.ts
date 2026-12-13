export const promptSections = ['boundary', 'verification'] as const
export const maxPromptSectionLength = 4_000

export type PromptSection = typeof promptSections[number]

export interface PromptOverride {
  text: string
  baseVersion: string
}

export interface PromptSettings {
  boundary?: PromptOverride
  verification?: PromptOverride
  teamNotes?: string
  revision: number
}

export type PromptSettingsUpdate = {
  [Field in keyof Omit<PromptSettings, 'revision'>]?: PromptSettings[Field] | null
} & { expectedRevision?: number }

export interface PromptSettingsView {
  settings: PromptSettings
  defaults: Record<PromptSection | 'teamNotes', string>
  defaultVersions: Record<PromptSection, string>
  from: 'settings' | 'defaults'
}

export type PromptSettingsConflict =
  | { error: 'stale_base'; defaultVersion: string }
  | { error: 'revision_conflict'; revision: number }
