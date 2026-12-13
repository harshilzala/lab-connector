-- CBC retention: no patient keeps more than N (default 4) CBC results; the
-- oldest samples' cbc_result rows are deleted 200 samples per statement, READ COMMITTED. patient_sample
-- rows and samples without a uhid are left alone. Same SQL the connector applies
-- at start (src/session/patient-history.ts) — keep them identical.
--
-- By hand (the daily event needs event_scheduler=ON and the EVENT privilege):
--   mysql.exe -u <user> -p <database> < scripts\cbc-retention.sql
-- Run it once now:   CALL cbc_retention_keep4(4);
-- Turn it off:       DROP EVENT IF EXISTS ev_cbc_retention;

DROP PROCEDURE IF EXISTS cbc_retention_keep4;
DELIMITER $$
CREATE PROCEDURE cbc_retention_keep4(IN keep_n INT)
main: BEGIN
  DECLARE lo INT DEFAULT 1;
  DECLARE hi INT DEFAULT 0;
  DECLARE old_iso VARCHAR(40);
  IF keep_n IS NULL OR keep_n < 1 THEN LEAVE main; END IF;
  SET old_iso = @@SESSION.transaction_isolation;
  SET SESSION transaction_isolation = 'READ-COMMITTED';
  DROP TEMPORARY TABLE IF EXISTS tmp_cbc_old;
  CREATE TEMPORARY TABLE tmp_cbc_old (seq INT NOT NULL AUTO_INCREMENT PRIMARY KEY, sample_id VARCHAR(40) NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8
    SELECT sample_id FROM (
      SELECT r.sample_id,
             ROW_NUMBER() OVER (PARTITION BY p.uhid ORDER BY MAX(r.run_at) DESC, r.sample_id DESC) AS rn
        FROM cbc_result r JOIN patient_sample p ON p.sample_id = r.sample_id
       WHERE p.uhid IS NOT NULL AND p.uhid <> ''
       GROUP BY p.uhid, r.sample_id
    ) ranked WHERE rn > keep_n;
  SELECT IFNULL(MAX(seq), 0) INTO hi FROM tmp_cbc_old;
  WHILE lo <= hi DO
    DELETE r FROM cbc_result r JOIN tmp_cbc_old t ON t.sample_id = r.sample_id
     WHERE t.seq BETWEEN lo AND lo + 199;
    SET lo = lo + 200;
  END WHILE;
  DROP TEMPORARY TABLE IF EXISTS tmp_cbc_old;
  SET SESSION transaction_isolation = old_iso;
END$$
DELIMITER ;

CREATE EVENT IF NOT EXISTS ev_cbc_retention ON SCHEDULE EVERY 1 DAY STARTS (TIMESTAMP(CURRENT_DATE, '02:30:00') + INTERVAL 1 DAY) DO CALL cbc_retention_keep4(4);
