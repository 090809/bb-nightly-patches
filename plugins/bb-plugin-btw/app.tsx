import {
  definePluginApp,
  type ExperimentalPanelController,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { BtwPanel } from "./src/BtwPanel.js";
import { BtwSettingsSection } from "./src/BtwSettingsSection.js";
import { BTW_TAB_REFERENCE, btwTabTarget } from "./src/btw-tab-target.js";
import {
  BTW_TAB_ID,
  DEFAULT_BTW_QUESTION,
  extractBtwComposerQuestion,
} from "./src/contract.js";

function openBtwWithComposerDraft(
  panel: ExperimentalPanelController,
  composer: PluginComposerApi | null,
  options: { forceSubmitDraft: boolean },
): boolean {
  const rawText = composer?.text ?? "";
  const btwQuestion = extractBtwComposerQuestion(rawText);

  if (btwQuestion !== null) {
    composer?.replace({ text: "", mentions: [] });
    return panel.openTab({
      tab: BTW_TAB_REFERENCE,
      target: {
        initialQuestion: btwQuestion.length > 0 ? btwQuestion : DEFAULT_BTW_QUESTION,
        autoSubmit: true,
        nonce: Date.now(),
      },
    });
  }

  if (options.forceSubmitDraft) {
    const trimmed = rawText.trim();
    if (trimmed.length > 0) {
      composer?.replace({ text: "", mentions: [] });
      return panel.openTab({
        tab: BTW_TAB_REFERENCE,
        target: {
          initialQuestion: trimmed,
          autoSubmit: true,
          nonce: Date.now(),
        },
      });
    }
  }

  return panel.openTab({
    tab: BTW_TAB_REFERENCE,
    target: { nonce: Date.now() },
  });
}

export default definePluginApp((app) => {
  app.slots.experimental_tab({
    context: { kind: "thread" },
    availability: "fixed",
    id: BTW_TAB_ID,
    title: "BTW",
    icon: "MessageQuestion",
    tooltip: "Ask /btw side questions about live thread progress",
    layout: "flush",
    component: BtwPanel,
    experimental_target: btwTabTarget,
  });

  app.commands.register({
    id: "toggle-btw",
    title: "Toggle BTW side panel",
    defaultShortcut: { key: "b", mod: true, shift: true },
    isAvailable: (context) => context.threadId !== null,
    run(context) {
      const btwQuestion = context.composer
        ? extractBtwComposerQuestion(context.composer.text)
        : null;
      if (btwQuestion !== null) {
        openBtwWithComposerDraft(context.panel, context.composer, {
          forceSubmitDraft: false,
        });
        return;
      }
      context.panel.toggleTab({ tab: BTW_TAB_REFERENCE });
    },
  });

  app.composer.customize({
    id: "btw-composer",
    scopes: ["thread"],
    sendMenu: [
      {
        id: "ask-btw",
        label: "Ask /btw",
        icon: "MessageQuestion",
        description:
          "Ask in the BTW side panel without interrupting the running turn or adding to context",
        run: ({ panel, composer }) => {
          openBtwWithComposerDraft(panel, composer, { forceSubmitDraft: true });
        },
      },
    ],
    plusMenu: [
      {
        id: "open-btw",
        label: "Ask /btw…",
        icon: "MessageQuestion",
        description: "Inspect live thread progress in the BTW side panel",
        run: ({ panel, composer }) => {
          openBtwWithComposerDraft(panel, composer, { forceSubmitDraft: false });
        },
      },
    ],
    richText: {
      effects: [
        {
          id: "btw-prefix",
          match(text) {
            const match = /^(\s*)(\/btw)(?=\s|$)/iu.exec(text);
            if (match === null) {
              return [];
            }
            const from = match[1]?.length ?? 0;
            return [{ from, to: from + 4 }];
          },
          className: "font-semibold text-primary",
        },
      ],
    },
  });

  app.slots.settingsSection({
    id: "btw-model-picker",
    title: "Quick provider & model picker",
    description:
      "Select which BB provider and model answer /btw questions. Leave on Auto to match the inspected thread.",
    component: BtwSettingsSection,
  });
});
