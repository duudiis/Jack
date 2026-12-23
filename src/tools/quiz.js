// Tools for the quote quiz (see src/quiz.js).

import { flat } from '../quiz.js';
import { A, E, findUser, input, N, S } from './registry.js';

const FOCUS = 'the quote quiz, which you host. A line from anyone here may be a guess: hand each guess to quiz_play and never judge one yourself. If they are only thinking out loud or joking among themselves, stay quiet';

export function quizTools(app) {
  const quiz = app.quiz;
  const inCall = (ctx) => (ctx.session ? null : 'The quiz is played out loud, in a voice call. There is none right now.');
  const playersOf = (ctx) => ctx.session.people().filter((p) => !p.bot && !app.settings?.isIgnored?.(p.id)).map((p) => String(p.id));
  const keepListening = (ctx) => ctx.session.setFocus({ users: [...new Set([...quiz.game.players, ...playersOf(ctx)])], what: FOCUS, minutes: 15 });

  /** After a question is over: its answer, and the next one or the end. */
  function moveOn(ctx) {
    const answer = quiz.answer();
    if (quiz.next()) return `${answer}\nScore: ${quiz.board()}.\nNow ask, right away:\n${quiz.ask()}`;
    const board = quiz.stop();
    ctx.session.focus = null;
    return `${answer}\nThat was the last question. Final score: ${board}. Announce the winner with some ceremony, and tease whoever came last.`;
  }

  return [
    {
      name: 'quiz_start',
      narrate: true,
      description:
        'Starts the "quem disse isso?" quiz in the call, which you host: real quotes from the group\'s past calls (who said it, how did it end) and who says a word the most. It takes some seconds to prepare. It sets your focus by itself. You are not told the answers: they come with quiz_play.',
      schema: input({
        rounds: N('how many questions, 3 to 20, default 8'),
        kinds: A({ type: 'string', enum: ['who', 'finish', 'most'] }, 'only these kinds: who said it, finish the sentence, who says a word the most. Leave out for the usual mix of all three; "quem disse isso" is just the name of the quiz, not a request for only that kind'),
      }),
      run: async ({ rounds, kinds }, ctx) => {
        const no = inCall(ctx);
        if (no) return no;
        if (quiz.current(ctx.session.id)) return `A quiz is already going on. ${quiz.ask()}\nTo begin another, stop this one first.`;
        const players = playersOf(ctx);
        if (!players.length) return 'There is nobody here to play.';
        await quiz.start({ guildId: ctx.guildId, sessionId: ctx.session.id, players, rounds: Math.max(3, Math.min(20, Math.round(Number(rounds) || 8))), kinds });
        keepListening(ctx);
        const text = `Ready. In one or two sentences: everyone may guess once per question, the first right one gets the point, and whoever recognises their own line keeps quiet. Then ask, reading the quote word for word, with feeling, in your own voice:\n${quiz.ask()}`;
        return { text, tools: ['quiz_play'] }; // brought into reach with it
      },
    },
    {
      name: 'quiz_play',
      silent: true, // the answer decides what is said
      description:
        'Everything during the quote quiz. "guess": one or more guesses people just made, each with who guessed and what they said. "hint": when they ask for one or are stuck. "skip": they give up on this question, or nobody knows. "repeat": the question again. "score", "stop" (ends it now). "ranking" is the all-time table. "leave_me_out" / "put_me_back": whether the person asking wants their own lines used in quizzes. When a question ends you get the answer and the next question together: react to the answer in a few words, tease, and go straight on.',
      schema: input({
        action: E(['guess', 'hint', 'skip', 'repeat', 'score', 'stop', 'ranking', 'leave_me_out', 'put_me_back'], 'default guess'),
        guesses: A({ type: 'object', properties: { player: S('who is guessing (name)'), answer: S('the name they gave, or the ending they said, in their words') }, required: ['answer'] }, 'for guess, in the order they were said'),
      }),
      run: async ({ action = 'guess', guesses }, ctx) => {
        if (action === 'leave_me_out' || action === 'put_me_back') {
          if (!ctx.requester) return 'They have to ask for this themselves.';
          quiz.setLeftOut(ctx.requester, action === 'leave_me_out');
          return action === 'leave_me_out' ? `${ctx.requesterName}'s lines will not be used from the next quiz on.` : `${ctx.requesterName}'s lines can be used again.`;
        }
        if (action === 'ranking') return quiz.ranking(ctx.guildId).join('\n') || 'Nobody has played yet.';
        const no = inCall(ctx);
        if (no) return no;
        if (!quiz.current(ctx.session.id)) return 'No quiz is going on. quiz_start begins one.';
        if (action === 'score') return `${quiz.board()}. Question ${quiz.game.at + 1} of ${quiz.game.questions.length} is open.`;
        if (action === 'stop') {
          ctx.session.focus = null;
          return `Stopped. ${quiz.answer()} Final score: ${quiz.stop()}.`;
        }
        keepListening(ctx);
        if (action === 'repeat') return quiz.ask();
        if (action === 'hint') return quiz.hint();
        if (action === 'skip') return `Nobody got it. ${moveOn(ctx)}`;

        if (!guesses?.length) return 'Give the guesses: [{player, answer}].';
        const q = quiz.question();
        const lines = [];
        for (const { player, answer } of guesses) {
          const here = ctx.session.people().find((p) => player && (flat(p.name) === flat(player) || flat(p.name).split(' ')[0] === flat(player)));
          const who = player ? here?.id || (await findUser(app, player, ctx)) : ctx.requester;
          if (!who) {
            lines.push(`I do not know who "${player || 'that'}" is, so that guess was not counted.`);
            continue;
          }
          const name = quiz.nameOf(who);
          let target = null;
          if (q.kind !== 'finish') {
            const option = (q.options || []).filter((id) => flat(quiz.nameOf(id)).split(' ').some((w) => w === flat(answer)) || flat(quiz.nameOf(id)) === flat(answer));
            target = /^(eu|me|myself|fui eu|sou eu|i did)$/.test(flat(answer)) ? who : option.length === 1 ? option[0] : await findUser(app, answer, ctx);
            if (!target) {
              lines.push(`"${answer}" is nobody I know, so ${name}'s guess was not counted. Ask who they mean.`);
              continue;
            }
          }
          const { result, over } = quiz.guess(who, { target, said: answer });
          if (result === 'again') lines.push(`${name} already guessed on this one: it does not count.`);
          else if (result === 'wrong') lines.push(`${name} is wrong.`);
          else if (result === 'own') lines.push(`${name} answered their own line: no point, and they gave it away.`);
          else lines.push(`${name} is RIGHT.`);
          if (over) return `${lines.join(' ')}${result === 'wrong' ? ' Nobody is left to guess.' : ''} ${moveOn(ctx)}`;
        }
        return `${lines.join(' ')} The question is still open: do not say or hint at who it could be. The others may still guess.`;
      },
    },
  ];
}
