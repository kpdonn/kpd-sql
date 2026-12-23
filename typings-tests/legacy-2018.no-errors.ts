/**
 * The 2018 "these must compile" file, queries untouched.
 *
 * One annotation changed: `courses` is declared as an array, because that is
 * what `json_agg` returns. In 2018 it was typed as a single object, and this
 * file agreed with the wrong type.
 */
import * as tsql from "../src/index.ts"

import { Class, Course, Student, StudentClass } from "../test/pg/college/tables.ts"

declare const db: tsql.Db

async function tests() {
  const query = db
    .select()
    .from(Class)
    .groupBy([Class.id, Class.courseId])
    .columns([Class.semesterId])

  {
    const test9 = db
      .select()
      .from(
        Student.leftJoin(
          Class.join(Course, Course.id.eq(Class.courseId)),
          Student.majorId.eq(Course.subjectId)
        )
      )
  }

  {
    const test: Array<{
      id: number
      firstName: string
      lastName: string
      majorId: number | null
    }> = await db
      .select()
      .from(
        Student.leftJoin(
          Class.join(Course, Course.id.eq(Class.courseId)),
          Student.majorId.eq(Course.subjectId)
        )
      )
      .columns([Student["*"]])
      .execute()
  }

  {
    const test = db
      .select()
      .from(Class)
      .groupBy([Class.id])
      .columns([Class["*"]])
  }

  {
    const test = db
      .select()
      .from(Class)
      .columns([tsql.count()])
  }

  {
    const test = db
      .select()
      .from(Class)
      .groupBy([Class.id])
      .columns([Class.id, tsql.count()])
  }

  {
    const test: Array<{
      count: number
    }> = await db
      .select()
      .from(Student)
      .columns([tsql.count()])
      .execute()
  }

  {
    const results: Array<{
      id: number
      firstName: string
      lastName: string
      majorId: number | null
      semesterId: number
      sum: number
      courses: Array<{
        id: number
        name: string
        subjectId: number
        creditHours: number
      }>
    }> = await db
      .select()
      .from(
        Student.join(StudentClass, Student.id.eq(StudentClass.studentId))
          .join(Class, Class.id.eq(StudentClass.classId))
          .join(Course, Course.id.eq(Class.courseId))
      )
      .groupBy([Student.id, Class.semesterId])
      .columns([
        Student["*"],
        Class.semesterId,
        tsql.sum(Course.creditHours),
        tsql.jsonAgg("courses", [Course["*"]]),
      ])
      .execute()
  }
}
