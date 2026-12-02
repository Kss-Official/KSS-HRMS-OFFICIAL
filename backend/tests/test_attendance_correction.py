"""Regression tests for attendance correction, quick status overrides, and unmark."""
import asyncio
import os
import sys
import uuid
from datetime import date, datetime, timezone
from types import SimpleNamespace

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import pytest
from fastapi import HTTPException

from app.api.v1.endpoints.attendance import (
    _apply_attendance_correction,
    delete_attendance_record,
    invalidate_records_cache,
)
from app.models.attendance import AttendanceRecord
from app.models.employee import Employee
from app.models.enums import AttendanceMethod, AttendanceStatus, UserRole
from app.schemas.attendance import AttendanceCorrectionRequest


class _ResultStub:
    def __init__(self, value):
        self._value = value

    def scalar_one_or_none(self):
        return self._value

    def scalar_one(self):
        return self._value


class _FakeAsyncSession:
    """Minimal AsyncSession double that stores one employee and one attendance row in RAM."""

    def __init__(self, emp: Employee, rec: AttendanceRecord | None = None):
        self.emp = emp
        self.rec = rec
        self.deleted = False

    async def execute(self, stmt):
        text = str(stmt)
        if "FROM employees" in text and "FROM attendance_records" not in text:
            return _ResultStub(self.emp)
        return _ResultStub(self.rec)

    def add(self, obj):
        if isinstance(obj, AttendanceRecord):
            if not obj.created_at:
                obj.created_at = datetime.now(timezone.utc)
            if not obj.updated_at:
                obj.updated_at = datetime.now(timezone.utc)
            if obj.working_minutes is None:
                obj.working_minutes = 0
            if obj.location_verified is None:
                obj.location_verified = True
            obj.breaks = []
            self.rec = obj

    async def delete(self, obj):
        if obj is self.rec:
            self.rec = None
            self.deleted = True

    async def commit(self):
        return None


def _make_actors():
    pm = SimpleNamespace(
        id=uuid.uuid4(),
        role=UserRole.PROJECT_MANAGER,
        employee_code="KSS2407003",
        email="d.koushik@kalpanaaasoftwaresolutions.in",
    )
    regular_emp = Employee(
        id=uuid.uuid4(),
        employee_code="KSS2407006",
        full_name="Kuruva Mahesh",
        email="kuruva.mahesh@kalpanaaa.in",
        department="IT",
        designation="UI/UX Designer",
        role=UserRole.EMPLOYEE,
    )
    target_emp = Employee(
        id=uuid.uuid4(),
        employee_code="KSS2407012",
        full_name="Satya Ranjan Das",
        email="satya@kalpanaaa.in",
        department="Engineering",
        designation="Tech Lead",
        role=UserRole.TECH_LEAD,
    )
    return pm, regular_emp, target_emp


def test_invalidate_records_cache_is_safe():
    assert invalidate_records_cache() is None


def test_correction_clears_wfh_and_check_in_out_and_enforces_auth():
    pm, regular_emp, emp = _make_actors()
    db = _FakeAsyncSession(emp=emp, rec=None)

    async def run():
        # 1. Unauthorized employee cannot override attendance or delete records
        with pytest.raises(HTTPException) as exc:
            await _apply_attendance_correction(
                AttendanceCorrectionRequest(employee_id=emp.id, date=date(2026, 11, 20), status="Present"),
                None,
                db,
                regular_emp,
            )
        assert exc.value.status_code == 403

        with pytest.raises(HTTPException) as del_exc:
            await delete_attendance_record(uuid.uuid4(), db, regular_emp)
        assert del_exc.value.status_code == 403

        # 2. Mark WFH creates record with is_wfh=True
        wfh_out = await _apply_attendance_correction(
            AttendanceCorrectionRequest(
                employee_id=emp.id,
                employee_code=emp.employee_code,
                date=date(2026, 11, 20),
                check_in_at=datetime(2026, 11, 20, 4, 0, tzinfo=timezone.utc),
                check_out_at=datetime(2026, 11, 20, 13, 0, tzinfo=timezone.utc),
                status="Work From Home",
                working_minutes=540,
                is_wfh=True,
            ),
            None,
            db,
            pm,
        )
        assert wfh_out.status == AttendanceStatus.WORK_FROM_HOME
        assert wfh_out.is_wfh is True
        assert wfh_out.attendance_method == AttendanceMethod.HR_CORRECTION

        # 3. Switching WFH -> Present clears is_wfh back to False
        present_out = await _apply_attendance_correction(
            AttendanceCorrectionRequest(
                record_id=wfh_out.id,
                employee_id=emp.id,
                date=date(2026, 11, 20),
                status="Present",
                is_wfh=False,
            ),
            None,
            db,
            pm,
        )
        assert present_out.status == AttendanceStatus.PRESENT
        assert present_out.is_wfh is False

        # 4. Switching Present -> On Leave with clear_check_in/clear_check_out clears timestamps & minutes
        leave_out = await _apply_attendance_correction(
            AttendanceCorrectionRequest(
                record_id=wfh_out.id,
                employee_id=emp.id,
                date=date(2026, 11, 20),
                status="On Leave",
                working_minutes=0,
                clear_check_in=True,
                clear_check_out=True,
                is_wfh=False,
            ),
            None,
            db,
            pm,
        )
        assert leave_out.status == AttendanceStatus.ON_LEAVE
        assert leave_out.check_in_at is None
        assert leave_out.check_out_at is None
        assert leave_out.working_minutes == 0
        assert leave_out.is_wfh is False

        # 5. Unmark / Delete removes the record cleanly
        res = await delete_attendance_record(wfh_out.id, db, pm)
        assert res["success"] is True
        assert db.deleted is True
        assert db.rec is None

    asyncio.run(run())
