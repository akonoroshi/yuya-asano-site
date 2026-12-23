// Shino's interface text and conversational lines, in both languages. Used by Chat.astro, and by
// scripts/chat/render-voice.mjs, which pre-records every line here that she can say out loud
// (the opening, fillers, backchannels, "Did you mean …?", "Something else" replies, repeat
// lead-ins, errors).
// After changing a spoken line, run `npm run chat:voice` so her voice matches the new text.
export function formatConfirmation(template: string, matchedText: string): string {
  return template.replace("{q}", () => matchedText.replace(/[?？]$/, ""));
}

export const chatStrings = {
  en: {
    region: "Chat with Shino, Yuya's AI companion",
    disclosure: "Shino is an AI companion, not Yuya. Answers come from his site and papers, and can be wrong.",
    intro: "Welcome to Yuya's website! I'm Shino, Yuya's AI companion. Ask me about his research, projects, or experience.",
    introProject: "Welcome to Yuya's website! I'm Shino, Yuya's AI companion. Ask me about this project, or anything else about Yuya.",
    label: "Your question",
    placeholder: "Ask anything about Yuya's work",
    send: "Send",
    micStart: "Ask by voice",
    micStop: "Stop listening",
    micConversation: "Start a voice conversation",
    voiceChoiceTitle: "How do you want to use voice?",
    modeConversation: "Conversation",
    modeConversationDesc: "The mic stays on. When you finish speaking, your question is sent.",
    modeTap: "Tap to ask",
    modeTapDesc: "Tap the mic for each question, then check the text before sending.",
    notNow: "Not now",
    // The small arrow next to the mic, once a mode is chosen: reopens the choice above.
    changeVoiceMode: "Change how you use voice",
    // Under the opening line while Shino's voice is off: turns her voice on and she greets out loud.
    hearShino: "Hear Shino",
    listeningNote: "Listening. Tap the mic to stop.",
    conversationFallback: "Conversation mode doesn't work in this browser, so voice is set to tap to ask.",
    idleStopped: "Stopped listening after a quiet minute. Tap the mic to start again.",
    // Said while a new question goes to the LLM in conversation mode. No facts, and short.
    fillers: ["Hmm, let me think.", "Let me see…", "Good question! Let me check."],
    // Said softly while the visitor is still talking, in conversation mode with Voice on (voice.ts).
    // Keep them short: they overlap the visitor's speech, and their words are removed from what
    // the recognizer hears (backchannel.ts), so avoid words visitors use in questions.
    backchannels: ["Mm-hmm.", "Uh-huh.", "I see.", "Right."],
    suggested: "Suggested questions",
    sources: "Sources",
    // Shino's conversational lines: friendly and upbeat (her personality lives here, not in the
    // factual answers). Lines a visitor can hear several times in one conversation get a few
    // phrasings, so she doesn't sound scripted. They carry no facts. {q} is the matched question.
    didYouMean: ["Wait, did you mean “{q}”?", "Just checking: did you mean “{q}”?", "Hmm, I want to make sure I heard you right. Did you mean “{q}”?"],
    yes: "Yes",
    somethingElse: "Something else",
    somethingElseReply: [
      "Got it! What do you want to know next?",
      "Sure! What should we talk about next?",
      "Okay! Pick a topic below, or ask me anything about Yuya.",
    ],
    // Said before a curated answer the visitor already heard in this conversation.
    repeatLeadIn: ["Like I said earlier:", "Here it is again:", "Quick recap of what I said:"],
    askAsSaid: "Ask what I said",
    youAsked: "You asked:",
    transcript: "Transcript",
    closeTranscript: "Close transcript",
    voiceLocal: "Voice is transcribed on your device.",
    voiceCloud: "Voice is transcribed by your browser's speech service.",
    loadFailed: "The chat didn't load. Refresh the page to try again.",
    voiceCredit: "Voice: {credit}",
    listen: {
      "not-allowed": "Microphone access is blocked. Allow it in your browser settings, or type your question.",
      "no-speech": "No speech was detected. Tap the microphone and try again.",
      unavailable: "Voice input isn't available right now. Type your question instead.",
    },
    // Shown in Shino's caption, so they're in her voice too, but still say exactly what to do.
    errors: {
      rate_limited: "Whoa, that's a lot of questions at once! Give me a minute, then try again.",
      turn_limit: "We've talked a lot! Refresh the page to start a new conversation.",
      daily_limit: "I've answered all the new questions I can for today. Try a suggested question, or email Yuya.",
      too_long: "That's a long question! Could you keep it under 500 characters?",
      unavailable: "Sorry, I couldn't answer that just now. Try a suggested question, or email Yuya.",
      bad_request: "Sorry, I couldn't answer that just now. Try a suggested question, or email Yuya.",
      interrupted: "Oops, my answer got cut off. Could you ask again?",
    },
  },
  ja: {
    region: "浅野のAIコンパニオン、しのと話す",
    disclosure: "しのはAIコンパニオンで、浅野本人ではありません。答えはサイトと論文にもとづきますが、誤りを含むことがあります。",
    intro: "浅野のサイトへようこそ！浅野のAIコンパニオン、しのです。研究やプロジェクト、経歴のこと、なんでも聞いてくださいね！",
    introProject: "浅野のサイトへようこそ！浅野のAIコンパニオン、しのです。このプロジェクトのことも、浅野のほかのことも、なんでも聞いてくださいね！",
    label: "質問",
    placeholder: "浅野について何でも質問する",
    send: "送信",
    micStart: "音声で質問",
    micStop: "聞き取りを止める",
    micConversation: "音声で会話する",
    voiceChoiceTitle: "音声の使い方を選んでください",
    modeConversation: "会話",
    modeConversationDesc: "マイクはオンのまま。話し終わると、そのまま質問が送られます。",
    modeTap: "タップして質問",
    modeTapDesc: "質問ごとにマイクをタップし、文字を確認してから送信します。",
    notNow: "今はやめる",
    changeVoiceMode: "音声の使い方を変える",
    hearShino: "しのの声を聞く",
    listeningNote: "聞き取り中です。マイクをタップすると止まります。",
    conversationFallback: "このブラウザでは会話モードが使えないため、タップして質問に切り替えました。",
    idleStopped: "しばらく音声がなかったため、聞き取りを止めました。マイクをタップすると再開します。",
    fillers: ["えっと、ちょっと待ってくださいね。", "そうですね…", "調べてみますね。"],
    backchannels: ["うん。", "うんうん。", "はい。", "ええ。", "なるほど。", "へえ。"],
    suggested: "おすすめの質問",
    sources: "出典",
    didYouMean: ["「{q}」という質問で合っていますか？", "確認させてくださいね。「{q}」という質問ですか？", "聞き間違えていたらごめんなさい。「{q}」という質問でしょうか？"],
    yes: "はい",
    somethingElse: "ほかのこと",
    somethingElseReply: [
      "了解です！次は何が知りたいですか？",
      "わかりました！次は何のお話をしましょうか？",
      "もちろんです！下から選ぶか、浅野のことをなんでも聞いてくださいね。",
    ],
    repeatLeadIn: ["さっきもお話しした内容ですね。", "もう一度お伝えしますね！", "おさらいしますね。"],
    askAsSaid: "話したとおりに質問する",
    youAsked: "質問：",
    transcript: "会話の履歴",
    closeTranscript: "履歴を閉じる",
    voiceLocal: "音声はお使いの端末内で文字に変換されます。",
    voiceCloud: "音声はブラウザの音声認識サービスで文字に変換されます。",
    loadFailed: "チャットを読み込めませんでした。ページを再読み込みしてください。",
    voiceCredit: "音声：{credit}",
    listen: {
      "not-allowed": "マイクへのアクセスがブロックされています。ブラウザの設定で許可するか、文字で入力してください。",
      "no-speech": "音声が検出されませんでした。マイクをタップしてもう一度話してください。",
      unavailable: "現在、音声入力を利用できません。文字で入力してください。",
    },
    errors: {
      rate_limited: "わっ、質問がたくさん届いています！1分ほど待ってから、もう一度聞いてくださいね。",
      turn_limit: "たくさんお話ししましたね！ページを再読み込みすると、新しい会話を始められます。",
      daily_limit: "今日お答えできる新しい質問は、ここまでなんです。おすすめの質問を試すか、メールでお問い合わせくださいね。",
      too_long: "長い質問ですね！500文字以内にまとめてもらえますか？",
      unavailable: "ごめんなさい、今はお答えできませんでした。おすすめの質問を試すか、メールでお問い合わせくださいね。",
      bad_request: "ごめんなさい、今はお答えできませんでした。おすすめの質問を試すか、メールでお問い合わせくださいね。",
      interrupted: "あっ、答えが途中で切れてしまいました。もう一度聞いてもらえますか？",
    },
  },
};
