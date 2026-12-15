"""Nightly ETL job for the throughput dashboard."""
from dataclasses import dataclass


@dataclass
class Batch:
    source: str
    rows: int


def throughput(batches: list[Batch], seconds: float) -> float:
    """Rows per second across all batches."""
    if seconds <= 0:
        raise ValueError("seconds must be positive")
    return sum(b.rows for b in batches) / seconds
