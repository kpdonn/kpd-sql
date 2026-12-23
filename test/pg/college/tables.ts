import { column, t, table } from "../../../src/index.ts"

export const Subject = table({
  name: "subject",
  columns: {
    id: column(t.int).primaryKey().hasDefault(),
    name: column(t.text),
  },
})

export const Student = table({
  name: "student",
  columns: {
    id: column(t.int).primaryKey().hasDefault(),
    firstName: column(t.text, "first_name"),
    lastName: column(t.text, "last_name"),
    majorId: column(t.int, "major_id").nullable(),
  },
})

export const Professor = table({
  name: "professor",
  columns: {
    id: column(t.int).primaryKey().hasDefault(),
    firstName: column(t.text, "first_name"),
    lastName: column(t.text, "last_name"),
    departmentId: column(t.int, "department_id"),
  },
})

export const Course = table({
  name: "course",
  columns: {
    id: column(t.int).primaryKey().hasDefault(),
    name: column(t.text),
    subjectId: column(t.int, "subject_id"),
    creditHours: column(t.int, "credit_hours"),
  },
})

export const Semester = table({
  name: "semester",
  columns: {
    id: column(t.int).primaryKey().hasDefault(),
    year: column(t.int),
  },
})

export const Class = table({
  name: "class",
  columns: {
    id: column(t.int).primaryKey().hasDefault(),
    courseId: column(t.int, "course_id"),
    semesterId: column(t.int, "semester_id"),
    professorId: column(t.int, "professor_id"),
  },
})

export const AssignmentType = table({
  name: "assignment_type",
  columns: {
    id: column(t.int).primaryKey().hasDefault(),
    name: column(t.text),
  },
})

export const Assignment = table({
  name: "assignment",
  columns: {
    id: column(t.int).primaryKey().hasDefault(),
    typeId: column(t.int, "type_id"),
    classId: column(t.int, "class_id"),
    pointsPossible: column(t.int, "points_possible"),
  },
})

export const StudentClass = table({
  name: "student_class",
  columns: {
    id: column(t.int).primaryKey().hasDefault(),
    studentId: column(t.int, "student_id"),
    classId: column(t.int, "class_id"),
  },
})

export const StudentAssignment = table({
  name: "student_assignment",
  columns: {
    id: column(t.int).primaryKey().hasDefault(),
    studentId: column(t.int, "student_id"),
    assignmentId: column(t.int, "assignment_id"),
    points: column(t.int, "points"),
  },
})
