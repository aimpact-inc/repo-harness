export const en = {
  'questions.title': 'Open questions',
  'questions.submit': 'Send answer',
  'questions.sending': 'Sending the answer…',
  'questions.answer': 'Answer: {answer}',
  'questions.answeredInPane': 'Answered in a terminal pane.',
  'questions.firstAnswerStays': 'This question already had an answer. The first answer stays.',
  'questions.answerInPane': 'Answer in the pane of the seat that asked, or in the orchestrator pane: {id} <answer>',
  'questions.answerInOrchestratorPane': 'Only the orchestrator pane can take this answer: {id} <answer>',
  'questions.unavailable.title': 'Questions unavailable',
  'questions.refused.title': 'The answer was not accepted',
  'questions.unconfirmed': 'The operator service did not confirm the answer. You can answer again; the first stored answer stays.',
} as const;

export const zh: Readonly<Record<keyof typeof en, string>> = {
  'questions.title': '待回答的问题',
  'questions.submit': '发送回答',
  'questions.sending': '正在发送回答…',
  'questions.answer': '回答：{answer}',
  'questions.answeredInPane': '已在终端窗格中回答。',
  'questions.firstAnswerStays': '这个问题已有回答，保留第一个回答。',
  'questions.answerInPane': '在提问席位的窗格或 orchestrator 窗格中回答：{id} <回答>',
  'questions.answerInOrchestratorPane': '只能在 orchestrator 窗格中回答：{id} <回答>',
  'questions.unavailable.title': '无法读取问题',
  'questions.refused.title': '回答未被接受',
  'questions.unconfirmed': 'operator 服务没有确认这个回答。可以再答一次，已保存的第一个回答会保留。',
};
