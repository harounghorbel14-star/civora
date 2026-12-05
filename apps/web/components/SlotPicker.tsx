import type { Translator } from '@civora/i18n';
import { byDay, dayOf, type Slots, whenOf } from '@/lib/appointments';
import type { Lang } from '@/lib/locales';

/**
 * The times of an office over a few days, one group of radio buttons per day (a fieldset named by the day, WCAG 1.3.1).
 * Only times with a free place are offered (the core does not return full ones); a time that fills between loading
 * and booking is refused with "slot taken". A time answered with no place left is still shown disabled rather than
 * dropped. Times are in the office's time zone. The surrounding form names the action and the submit button.
 */
export function SlotPicker({ t, lang, slots, except }: { t: Translator; lang: Lang; slots: Slots; except?: string }) {
  const days = byDay(slots.slots.filter((s) => s.id !== except), slots.timeZone);
  if (days.length === 0) return <p data-testid="slots-none">{t.t('appt.new.none')}</p>;
  return (
    <div className="stack" data-testid="slots">
      {days.map((d) => (
        <fieldset key={d.day} data-day={d.day}>
          <legend>{dayOf(d.slots[0]!.startsAt, lang, slots.timeZone)}</legend>
          {d.slots.map((s) => {
            const time = whenOf(s.startsAt, lang, slots.timeZone, false);
            return (
              <label key={s.id} className="choice">
                <input type="radio" name="slotId" value={s.id} required disabled={s.available < 1} data-testid="slot" data-starts={s.startsAt} data-available={s.available} />{' '}
                {s.available < 1 ? t.t('appt.slot.full', { time }) : t.t('appt.slot', { time, count: s.available })}
              </label>
            );
          })}
        </fieldset>
      ))}
    </div>
  );
}
