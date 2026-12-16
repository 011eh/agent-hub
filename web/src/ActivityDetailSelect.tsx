import { activityDetailLevels, setActivityDetail, useActivityDetail } from "./activityDetail";
import { text } from "./strings";

export function ActivityDetailSelect({ id, quick = false }: { id?: string; quick?: boolean }) {
  const detail = useActivityDetail();
  return <select id={id} className={quick ? "activity-detail-quick" : "settings-input"} aria-label={text.activityDetail} title={text.activityDetail} value={detail} onChange={event => setActivityDetail(event.target.value as typeof detail)}>
    {activityDetailLevels.map(level => <option key={level} value={level}>{text.activityDetailLevels[level]}</option>)}
  </select>;
}
