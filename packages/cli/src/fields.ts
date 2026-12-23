// The fields a report is asked for unless told otherwise, for each type of report.
export const REPORT_SUMMARY_FIELDMASK = "report_key,type,date,platform,place_id,keyword,location.name,brand.name,area.label,grid_size,radius,measurement,points,found_in,arp,atrp,solv,saiv,bps,unique_competitors,public_url,insights.solv_competitors";
// The summary, so that it can be shown whole when there is no map, and what the map is drawn from.
export const MAP_FIELDMASK = `${REPORT_SUMMARY_FIELDMASK},ai_place_id,data_points`;
export const TREND_SUMMARY_FIELDMASK = "report_key,last_date,platform,keyword,location.name,grid_size,radius,measurement,scan_count,arp,arp_move,atrp,atrp_move,solv,solv_move,saiv,saiv_move,public_url";
export const COMPETITOR_SUMMARY_FIELDMASK = "report_key,date,platform,keyword,grid_size,radius,measurement,points,public_url,businesses.*.place_id,businesses.*.name,businesses.*.arp,businesses.*.atrp,businesses.*.solv,businesses.*.saiv";
export const KEYWORD_SUMMARY_FIELDMASK = "report_key,last_date,keyword,location_count,scan_count,avg_arp,avg_atrp,avg_solv,public_url";
export const LOCATION_SUMMARY_FIELDMASK = "report_key,date,place_id,location.name,keyword_count,scan_count,avg_arp,avg_atrp,avg_solv,public_url";
export const CAMPAIGN_SUMMARY_FIELDMASK = "report_key,name,status,locations,keywords,arp,atrp,solv,saiv,frequency,last_run,next_run,scans,grid_size,radius,measurement";
