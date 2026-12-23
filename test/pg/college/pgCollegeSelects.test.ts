import type { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import * as tsql from "../../../src/index.ts"
import { PgPlugin } from "../../../src/index.ts"
import { database } from "../database.ts"
import { Class, Course, Student, StudentClass } from "./tables.ts"

// These are the queries from the 2018 test file, bodies untouched. The only
// thing that changed is where the database comes from: an in-process PGlite
// instead of a Postgres server on localhost:5432.
let pool: PGlite
const db = tsql.init(PgPlugin.init({ query: (text, values) => pool.query(text, values) }))

beforeAll(async () => {
  pool = await database("college/postgres-college-init.sql")
})

afterAll(async () => {
  await pool.close()
})

describe("college select tests", () => {
  it("trivial group by test", async () => {
    const query = db
      .select()
      .from(Class)
      .groupBy([Class.id, Class.courseId])
      .columns([Class.semesterId])

    expect(query.toSql()).toMatchSnapshot()
    const results = await query.execute()
    expect(results).toMatchSnapshot()
  })

  it("number students", async () => {
    const query = db
      .select()
      .from(Student)
      .columns([tsql.count()])

    expect(query.toSql()).toMatchSnapshot()
    const results = await query.execute()
    expect(results).toMatchSnapshot()
  })

  it("Students credit hours by semester", async () => {
    const query = db
      .select()
      .from(
        Student.join(StudentClass, Student.id.eq(StudentClass.studentId))
          .join(Class, Class.id.eq(StudentClass.classId))
          .join(Course, Course.id.eq(Class.courseId))
      )
      .groupBy([Student.id, Class.semesterId])
      .columns([Student["*"], Class.semesterId, tsql.sum(Course.creditHours)])

    expect(query.toSql()).toMatchSnapshot()
    const results = await query.execute()
    expect(results).toMatchSnapshot()
  })

  it("Students credit hours by semester plus courses", async () => {
    const query = db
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

    expect(query.toSql()).toMatchSnapshot()
    const results = await query.execute()
    expect(results).toMatchSnapshot()
  })
})
