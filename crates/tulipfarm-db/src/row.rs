use std::fmt::Display;
use tokio_postgres::row::RowIndex;
use tokio_postgres::{Error, Row};

pub fn try_get_i64<I>(row: &Row, idx: I) -> Result<i64, Error>
where
    I: RowIndex + Display + Copy,
{
    match row.try_get::<_, i64>(idx) {
        Ok(value) => Ok(value),
        Err(err) => {
            if let Ok(value) = row.try_get::<_, i32>(idx) {
                return Ok(i64::from(value));
            }
            if let Ok(value) = row.try_get::<_, i16>(idx) {
                return Ok(i64::from(value));
            }
            Err(err)
        }
    }
}

pub fn get_i64<I>(row: &Row, idx: I) -> i64
where
    I: RowIndex + Display + Copy,
{
    match try_get_i64(row, idx) {
        Ok(value) => value,
        Err(err) => panic!("error retrieving column {idx}: {err}"),
    }
}

pub fn try_get_opt_i64<I>(row: &Row, idx: I) -> Result<Option<i64>, Error>
where
    I: RowIndex + Display + Copy,
{
    match row.try_get::<_, Option<i64>>(idx) {
        Ok(value) => Ok(value),
        Err(err) => {
            if let Ok(value) = row.try_get::<_, Option<i32>>(idx) {
                return Ok(value.map(i64::from));
            }
            if let Ok(value) = row.try_get::<_, Option<i16>>(idx) {
                return Ok(value.map(i64::from));
            }
            Err(err)
        }
    }
}

pub fn get_opt_i64<I>(row: &Row, idx: I) -> Option<i64>
where
    I: RowIndex + Display + Copy,
{
    match try_get_opt_i64(row, idx) {
        Ok(value) => value,
        Err(err) => panic!("error retrieving column {idx}: {err}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pool::connect_client;

    #[tokio::test]
    async fn reads_int2_int4_int8_and_nulls_from_postgres() {
        let Ok(url) = std::env::var("DATABASE_URL") else {
            return;
        };
        let client = connect_client(&url).await.expect("connect to DATABASE_URL");
        let row = client
            .query_one(
                "SELECT 7::int2 AS s, 42::int4 AS i, 9000000000::int8 AS b, \
                 NULL::int2 AS ns, NULL::int4 AS ni, NULL::int8 AS nb, 'nope'::text AS t",
                &[],
            )
            .await
            .expect("query integer widths");

        assert_eq!(get_i64(&row, 0), 7);
        assert_eq!(get_i64(&row, "s"), 7);
        assert_eq!(get_i64(&row, 1), 42);
        assert_eq!(get_i64(&row, "i"), 42);
        assert_eq!(get_i64(&row, 2), 9_000_000_000);
        assert_eq!(get_i64(&row, "b"), 9_000_000_000);

        assert_eq!(get_opt_i64(&row, 0), Some(7));
        assert_eq!(get_opt_i64(&row, 1), Some(42));
        assert_eq!(get_opt_i64(&row, 2), Some(9_000_000_000));
        assert_eq!(get_opt_i64(&row, "ns"), None);
        assert_eq!(get_opt_i64(&row, "ni"), None);
        assert_eq!(get_opt_i64(&row, "nb"), None);

        assert!(try_get_i64(&row, "t").is_err());
        assert!(try_get_opt_i64(&row, "t").is_err());
        assert!(try_get_i64(&row, "ni").is_err());
    }
}
