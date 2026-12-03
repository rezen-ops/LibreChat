import logger from '~/config/winston';

/**
 * KMH: the agency's prompt categories, replacing upstream's generic list (Ideas,
 * Travel, Roleplay…). Values are the categories the TypingMind import gave the
 * prompts, so every existing prompt lands in one; `imported` is the catch-all.
 * Labels are plain text: the client passes them through i18next, which returns
 * an unknown key as written (so no "." or ":" in a label).
 */
const options = [
  { label: 'Client Communication', value: 'client_communication' },
  { label: 'Strategic Planning', value: 'strategic_planning' },
  { label: 'Strategic Workflows', value: 'enhanced_strategic_workflow_prompts' },
  { label: 'Lifecycle Analysis', value: 'lifecycle_analysis' },
  { label: 'RIP Analysis', value: 'rip_analysis' },
  { label: 'Campaign Tools', value: 'campaign_tools' },
  { label: 'BFCM', value: 'bfcm' },
  { label: 'SMS', value: 'sms_specific_prompts' },
  { label: 'Copywriting', value: 'essential_copywriting_prompts' },
  { label: 'Copywriting Training', value: 'essential_training_for_writing_copy' },
  { label: 'Copy & Design', value: 'copy_design' },
  { label: 'Onboarding', value: 'onboarding' },
  { label: 'SOPs', value: 'kmh_sop_agent' },
  { label: 'Training Docs', value: 'kmh_training_agent' },
  { label: 'Internal Tools', value: 'kmh_internal_tools' },
  { label: 'Customer Support', value: 'customer-support' },
  { label: 'Other', value: 'imported' },
] as const;

export type CategoryOption = { label: string; value: string };

export function createCategoriesMethods(_mongoose: typeof import('mongoose')): {
  getCategories: () => Promise<CategoryOption[]>;
} {
  /**
   * Retrieves the categories.
   */
  async function getCategories(): Promise<CategoryOption[]> {
    try {
      return [...options];
    } catch (error) {
      logger.error('Error getting categories', error);
      return [];
    }
  }

  return { getCategories };
}

export type CategoriesMethods = ReturnType<typeof createCategoriesMethods>;
