/**
 * Asks `targets` in turn until one answers: `ask(target)` resolves with the answer or throws, and a
 * throw moves on to the next. A target that takes longer than `hedgeMs` gets company: the next one
 * is asked as well, up to `hedges` times, and the first answer wins. Waiting out a timeout instead
 * held everything on one stuck endpoint. Rejects with the last error when nobody answers, or at the
 * first error marked `final`: one the other targets would answer the same way.
 */
export function firstAnswer(targets, ask, { hedgeMs = 700, hedges = 2 } = {}) {
  return new Promise((resolve, reject) => {
    let next = 0
    let asking = 0
    let left = hedges
    let timer = null
    let lastError = new Error('no endpoint to ask')

    const walk = async () => {
      while (next < targets.length) {
        try {
          return resolve(await ask(targets[next++]))
        } catch (error) {
          lastError = error
          if (error?.final) next = targets.length
        }
      }
      if (--asking === 0) reject(lastError)
    }
    const start = () => {
      asking++
      if (left-- > 0) timer = setTimeout(() => { if (next < targets.length) start() }, hedgeMs)
      walk().finally(() => clearTimeout(timer))
    }
    start()
  })
}
